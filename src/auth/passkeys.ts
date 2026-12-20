import { createHash, randomBytes } from 'node:crypto';
import { BadRequestException, Body, ConflictException, Controller, Delete, Get, HttpCode, NotFoundException, Param, Post, ServiceUnavailableException, UnauthorizedException } from '@nestjs/common';
import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticationResponseJSON,
  type AuthenticatorTransportFuture,
  type RegistrationResponseJSON,
} from '@simplewebauthn/server';
import { isoBase64URL } from '@simplewebauthn/server/helpers';
import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';
import { AllowTokens, Ctx, Public, type AuthContext } from './auth-context.js';
import { AuthService } from './auth.service.js';
import { AuditService } from '../audit/audit.service.js';
import { DatabaseService } from '../database/database.service.js';
import { isUuid } from '../common/entity.js';

/**
 * F135 Back Office sign-in without passwords:
 * - Passkeys (WebAuthn) registered from Settings, used for discoverable-credential login.
 * - QR login: the login screen shows a QR code; an already signed-in phone or browser approves it.
 * - Google / Apple sign-in: the browser obtains an ID token from the provider and the server verifies it against the
 *   provider's published keys. Accounts are linked by verified email to existing users (no self sign-up this way).
 *   Needs GOOGLE_CLIENT_ID / APPLE_CLIENT_ID; without them the buttons are hidden and the endpoints refuse.
 */
const rpId = () => process.env.WEBAUTHN_RP_ID ?? 'localhost';
const origins = () => (process.env.WEBAUTHN_ORIGINS ?? 'http://localhost:5174').split(',').map((s) => s.trim()).filter(Boolean);
const sha256 = (v: string) => createHash('sha256').update(v).digest('hex');
const CHALLENGE_TTL = "interval '5 minutes'";
const QR_TTL = "interval '2 minutes'";

const SSO: Record<string, { jwks: string; issuers: string[]; clientId: () => string | undefined }> = {
  google: { jwks: 'https://www.googleapis.com/oauth2/v3/certs', issuers: ['https://accounts.google.com', 'accounts.google.com'], clientId: () => process.env.GOOGLE_CLIENT_ID },
  apple: { jwks: 'https://appleid.apple.com/auth/keys', issuers: ['https://appleid.apple.com'], clientId: () => process.env.APPLE_CLIENT_ID },
};
const keySets = new Map<string, JWTVerifyGetKey>();

@Controller('v1/auth')
export class PasswordlessController {
  constructor(
    private readonly db: DatabaseService,
    private readonly auth: AuthService,
    private readonly audit: AuditService,
  ) {}

  // ------------------------------------------------------------------ passkeys

  @AllowTokens('user')
  @Get('passkeys')
  async list(@Ctx() ctx: AuthContext) {
    const rows = await this.db.query('SELECT id, name, created_at, last_used_at FROM passkeys WHERE user_id = $1 AND business_id = $2 ORDER BY created_at', [ctx.userId, ctx.businessId]);
    return rows.map((r) => ({ id: r.id, name: r.name, createdAt: r.created_at, lastUsedAt: r.last_used_at }));
  }

  @AllowTokens('user')
  @Delete('passkeys/:id')
  async remove(@Ctx() ctx: AuthContext, @Param('id') id: string) {
    const [row] = await this.db.query('DELETE FROM passkeys WHERE id = $1 AND user_id = $2 AND business_id = $3 RETURNING id', [id, ctx.userId, ctx.businessId]);
    if (!row) throw new NotFoundException('passkey not found');
    await this.audit.log(ctx, { action: 'passkey.remove', entity: 'user', entityId: ctx.userId });
    return { deleted: true };
  }

  @AllowTokens('user')
  @Post('passkeys/register/options')
  @HttpCode(200)
  async registerOptions(@Ctx() ctx: AuthContext) {
    const user = await this.db.one('SELECT id, email, name FROM users WHERE id = $1 AND business_id = $2', [ctx.userId, ctx.businessId]);
    if (!user) throw new UnauthorizedException();
    const existing = await this.db.query('SELECT id, transports FROM passkeys WHERE user_id = $1', [user.id]);
    const options = await generateRegistrationOptions({
      rpName: 'Cloud Till Back Office',
      rpID: rpId(),
      userName: user.email,
      userDisplayName: user.name ?? user.email,
      userID: new TextEncoder().encode(user.id),
      attestationType: 'none',
      excludeCredentials: existing.map((p) => ({ id: p.id, transports: p.transports ? (p.transports.split(',') as AuthenticatorTransportFuture[]) : undefined })),
      authenticatorSelection: { residentKey: 'required', userVerification: 'required' },
    });
    await this.db.query(`INSERT INTO auth_challenges (kind, user_id, challenge, expires_at) VALUES ('passkey_register', $1, $2, now() + ${CHALLENGE_TTL})`, [user.id, options.challenge]);
    return options;
  }

  @AllowTokens('user')
  @Post('passkeys/register')
  async register(@Ctx() ctx: AuthContext, @Body() body: { response: RegistrationResponseJSON; name?: string }) {
    if (!body?.response?.response?.clientDataJSON) throw new BadRequestException('response is required');
    const challenge = this.challengeOf(body.response.response.clientDataJSON);
    const [ch] = await this.db.query(
      "UPDATE auth_challenges SET consumed = true WHERE kind = 'passkey_register' AND user_id = $1 AND challenge = $2 AND NOT consumed AND expires_at > now() RETURNING id",
      [ctx.userId, challenge],
    );
    if (!ch) throw new UnauthorizedException('Passkey request expired. Try again.');
    let result;
    try {
      result = await verifyRegistrationResponse({ response: body.response, expectedChallenge: challenge, expectedOrigin: origins(), expectedRPID: rpId(), requireUserVerification: true });
    } catch (e) {
      throw new BadRequestException('Passkey could not be verified: ' + (e as Error).message);
    }
    if (!result.verified || !result.registrationInfo) throw new BadRequestException('Passkey could not be verified');
    const c = result.registrationInfo.credential;
    const name = String(body.name ?? 'Passkey').slice(0, 60) || 'Passkey';
    await this.db.query('INSERT INTO passkeys (id, business_id, user_id, public_key, counter, transports, name) VALUES ($1,$2,$3,$4,$5,$6,$7)', [
      c.id, ctx.businessId, ctx.userId, isoBase64URL.fromBuffer(c.publicKey), c.counter, c.transports?.join(',') ?? null, name,
    ]);
    await this.audit.log(ctx, { action: 'passkey.add', entity: 'user', entityId: ctx.userId, after: { name } });
    return { id: c.id, name };
  }

  @Public()
  @Post('passkeys/login/options')
  @HttpCode(200)
  async loginOptions() {
    const options = await generateAuthenticationOptions({ rpID: rpId(), userVerification: 'required', allowCredentials: [] });
    const [ch] = await this.db.query(`INSERT INTO auth_challenges (kind, challenge, expires_at) VALUES ('passkey_login', $1, now() + ${CHALLENGE_TTL}) RETURNING id`, [options.challenge]);
    return { ...options, challengeId: ch.id };
  }

  @Public()
  @Post('passkeys/login')
  @HttpCode(200)
  async login(@Body() body: { challengeId: string; response: AuthenticationResponseJSON }) {
    if (!isUuid(body?.challengeId) || !body?.response?.id || !body.response.response?.clientDataJSON) throw new BadRequestException('challengeId and response are required');
    const [ch] = await this.db.query(
      "UPDATE auth_challenges SET consumed = true WHERE id = $1 AND kind = 'passkey_login' AND NOT consumed AND expires_at > now() RETURNING challenge",
      [body.challengeId],
    );
    if (!ch) throw new UnauthorizedException('Sign-in request expired. Try again.');
    const [pk] = await this.db.query('SELECT * FROM passkeys WHERE id = $1', [body.response.id]);
    if (!pk) throw new UnauthorizedException('Passkey not recognised');
    let result;
    try {
      result = await verifyAuthenticationResponse({
        response: body.response,
        expectedChallenge: ch.challenge,
        expectedOrigin: origins(),
        expectedRPID: rpId(),
        requireUserVerification: true,
        credential: { id: pk.id, publicKey: isoBase64URL.toBuffer(pk.public_key), counter: Number(pk.counter), transports: pk.transports ? (pk.transports.split(',') as AuthenticatorTransportFuture[]) : undefined },
      });
    } catch {
      throw new UnauthorizedException('Passkey could not be verified');
    }
    if (!result.verified) throw new UnauthorizedException('Passkey could not be verified');
    await this.db.query('UPDATE passkeys SET counter = $2, last_used_at = now() WHERE id = $1', [pk.id, result.authenticationInfo.newCounter]);
    return this.auth.sessionFor(pk.user_id, { strong: true });
  }

  private challengeOf(clientDataJSON: string): string {
    try {
      const data = JSON.parse(isoBase64URL.toUTF8String(clientDataJSON)) as { challenge?: string };
      if (!data.challenge) throw new Error('missing');
      return data.challenge;
    } catch {
      throw new BadRequestException('invalid clientDataJSON');
    }
  }

  // ------------------------------------------------------------------ QR login

  /** Login screen asks for a QR session. The poll secret stays in that browser; the QR only carries the id. */
  @Public()
  @Post('qr/start')
  @HttpCode(200)
  async qrStart() {
    const pollSecret = randomBytes(24).toString('base64url');
    const [row] = await this.db.query(`INSERT INTO auth_challenges (kind, challenge, expires_at) VALUES ('qr_login', $1, now() + ${QR_TTL}) RETURNING id, expires_at`, [sha256(pollSecret)]);
    return { id: row.id, pollSecret, expiresAt: row.expires_at };
  }

  /** A signed-in Back Office user (e.g. on their phone) approves the QR they scanned. */
  @AllowTokens('user')
  @Post('qr/:id/approve')
  @HttpCode(200)
  async qrApprove(@Ctx() ctx: AuthContext, @Param('id') id: string) {
    if (!isUuid(id)) throw new BadRequestException('invalid code');
    const [row] = await this.db.query(
      "UPDATE auth_challenges SET approved_user_id = $2 WHERE id = $1 AND kind = 'qr_login' AND approved_user_id IS NULL AND NOT consumed AND expires_at > now() RETURNING id",
      [id, ctx.userId],
    );
    if (!row) throw new ConflictException('This QR code has expired or was already used');
    await this.audit.log(ctx, { action: 'auth.qr.approve', entity: 'user', entityId: ctx.userId });
    return { approved: true };
  }

  @Public()
  @Post('qr/:id/poll')
  @HttpCode(200)
  async qrPoll(@Param('id') id: string, @Body() body: { pollSecret: string; code?: string }) {
    if (!isUuid(id) || typeof body?.pollSecret !== 'string') throw new BadRequestException('id and pollSecret are required');
    const [row] = await this.db.query("SELECT * FROM auth_challenges WHERE id = $1 AND kind = 'qr_login' AND challenge = $2", [id, sha256(body.pollSecret)]);
    if (!row || row.consumed) throw new UnauthorizedException('QR session not found');
    if (!row.approved_user_id) {
      if (new Date(row.expires_at).getTime() < Date.now()) throw new UnauthorizedException('QR code expired');
      return { status: 'waiting' };
    }
    const session = await this.auth.sessionFor(row.approved_user_id, { code: body.code });
    const [done] = await this.db.query('UPDATE auth_challenges SET consumed = true WHERE id = $1 AND NOT consumed RETURNING id', [id]);
    if (!done) throw new UnauthorizedException('QR session already used');
    return { status: 'approved', ...session };
  }

  // ------------------------------------------------------------------ Google / Apple

  @Public()
  @Get('sso/config')
  ssoConfig() {
    return Object.fromEntries(Object.entries(SSO).map(([k, v]) => [k, v.clientId() ? { clientId: v.clientId() } : null]));
  }

  @Public()
  @Post('sso/:provider')
  @HttpCode(200)
  async sso(@Param('provider') provider: string, @Body() body: { idToken: string; code?: string }) {
    const cfg = SSO[provider];
    if (!cfg) throw new NotFoundException('unknown provider');
    const audience = cfg.clientId();
    if (!audience) throw new ServiceUnavailableException(provider + ' sign-in is not configured');
    if (typeof body?.idToken !== 'string' || body.idToken.length > 8000) throw new BadRequestException('idToken is required');
    let keys = keySets.get(provider);
    if (!keys) {
      keys = createRemoteJWKSet(new URL(cfg.jwks));
      keySets.set(provider, keys);
    }
    let claims: Record<string, unknown>;
    try {
      claims = (await jwtVerify(body.idToken, keys, { issuer: cfg.issuers, audience })).payload;
    } catch {
      throw new UnauthorizedException('Sign-in token could not be verified');
    }
    const subject = typeof claims.sub === 'string' ? claims.sub : '';
    if (!subject) throw new UnauthorizedException('Sign-in token has no subject');
    let [link] = await this.db.query('SELECT user_id FROM user_identities WHERE provider = $1 AND subject = $2', [provider, subject]);
    if (!link) {
      const verified = claims.email_verified === true || claims.email_verified === 'true';
      if (!verified || typeof claims.email !== 'string') throw new UnauthorizedException('Use an account with a verified email address');
      const [user] = await this.db.query('SELECT id FROM users WHERE lower(email) = lower($1)', [claims.email]);
      if (!user) throw new UnauthorizedException('No Back Office user has this email address. Ask the account owner to invite you.');
      await this.db.query('INSERT INTO user_identities (provider, subject, user_id) VALUES ($1, $2, $3) ON CONFLICT DO NOTHING', [provider, subject, user.id]);
      link = { user_id: user.id };
    }
    return this.auth.sessionFor(link.user_id, { code: body.code });
  }
}

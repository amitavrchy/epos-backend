import {BadRequestException,Body,ConflictException,Controller,ForbiddenException,Get,Param,Post,Put,Query} from '@nestjs/common';
import {AllowTokens,Ctx,RequirePermission,type AuthContext} from '../auth/auth-context.js';
import {DatabaseService,type Row} from '../database/database.service.js';
import {crudController} from '../common/crud.controller.js';
import {isUuid,toApi} from '../common/entity.js';
import {hashSecret} from '../auth/crypto.js';

export const ClockTypes=crudController({path:'v1/ClockingType',def:{table:'clocking_types',name:'clocking_type',orderBy:'name',fields:{name:{type:'string',required:true,max:100},multiplier:{type:'number',required:true,min:0,max:100}}}});
@Controller('v1')
export class Workforce{
 constructor(private readonly db:DatabaseService){}
 @Post('Clocking')
 @AllowTokens('staff')
 async clock(@Ctx() ctx:AuthContext,@Body() body:Row){
 return this.db.tx(async q=>{
 const [staff]=await q.query('SELECT hourly_rate FROM staff WHERE id=$1 AND business_id=$2 FOR UPDATE',[ctx.staffId,ctx.businessId]);
 if(body.startedAt||body.endedAt)throw new BadRequestException('Use current time for clocking');
 if(body.action==='out'){
 const [record]=await q.query('UPDATE clockings SET ended_at=now() WHERE staff_id=$1 AND ended_at IS NULL RETURNING *',[ctx.staffId]);
 if(!record)throw new ConflictException('Clock in first');
 return toApi(record);
 }
 if(body.action!=='in')throw new BadRequestException('Choose in or out');
 const [type]=body.typeId?await q.query('SELECT * FROM clocking_types WHERE id=$1 AND business_id=$2',[isUuid(body.typeId)?body.typeId:null,ctx.businessId]):[];
 if(body.typeId&&!type)throw new BadRequestException('Unknown clocking type');
 const [row]=await q.query('INSERT INTO clockings(business_id,staff_id,location_id,type_id,multiplier,hourly_rate) VALUES($1,$2,$3,$4,$5,$6) ON CONFLICT DO NOTHING RETURNING *',[ctx.businessId,ctx.staffId,ctx.locationId,type?.id??null,type?.multiplier??1,staff.hourly_rate]);
 if(!row)throw new ConflictException('Already clocked in');
 return toApi(row);
 });
 }
 @Get(['Clocking','Clocking/GetByDate','Clocking/GetByDate/:startDate/:endDate','Clocking/:id'])
 @RequirePermission('canAccessBackOffice')
 async payroll(@Ctx() ctx:AuthContext,@Param() p:Row,@Query() f:Row){
 const rows=await this.db.query(`SELECT c.*,s.name,t.name AS clocking_type,round(extract(epoch FROM c.ended_at-c.started_at)/3600,3) AS hours,
 round(extract(epoch FROM c.ended_at-c.started_at)/3600*c.hourly_rate*c.multiplier)::int AS pay
 FROM clockings c JOIN staff s ON s.id=c.staff_id LEFT JOIN clocking_types t ON t.id=c.type_id
 WHERE c.business_id=$1 AND ($2::uuid IS NULL OR c.id=$2) AND ($3::timestamptz IS NULL OR c.started_at>=$3) AND ($4::timestamptz IS NULL OR c.started_at<$4) ORDER BY started_at DESC`,[ctx.businessId,p.id??null,p.startDate??f.from??null,p.endDate??f.to??null]);
 return p.id?rows[0]?toApi(rows[0]):null:rows.map(r=>toApi(r));
 }
 @Put('Clocking/:id')
 @RequirePermission('canAccessBackOffice')
 async correct(@Ctx() ctx:AuthContext,@Param('id') id:string,@Body() body:Row){
 if(!isUuid(id)||!Number.isFinite(Date.parse(body.startedAt))||!Number.isFinite(Date.parse(body.endedAt))||Date.parse(body.startedAt)>=Date.parse(body.endedAt)||Date.parse(body.endedAt)>Date.now())throw new BadRequestException('Invalid clocking times');
 const [r]=await this.db.query('UPDATE clockings SET started_at=$1,ended_at=$2 WHERE id=$3 AND business_id=$4 AND ended_at IS NOT NULL RETURNING *',[body.startedAt,body.endedAt,id,ctx.businessId]);
 if(!r)throw new ConflictException('Choose an existing closed clocking');
 return toApi(r);
 }
 @Post('BankingShift')
 @AllowTokens('staff')
 @RequirePermission('canServerBank')
 shift(@Ctx() ctx:AuthContext,@Body() body:Row){
 return this.db.tx(async q=>{
 await q.query('SELECT id FROM staff WHERE id=$1 FOR UPDATE',[ctx.staffId]);
 if(body.action==='open'){
 const [s]=await q.query('INSERT INTO banking_shifts(business_id,device_id,staff_id) VALUES($1,$2,$3) ON CONFLICT DO NOTHING RETURNING *',[ctx.businessId,ctx.deviceId,ctx.staffId]);
 if(!s)throw new ConflictException('Already open');
 }
 const [shift]=await q.query('SELECT * FROM banking_shifts WHERE business_id=$1 AND device_id=$2 AND staff_id=$3 AND closed_at IS NULL FOR UPDATE',[ctx.businessId,ctx.deviceId,ctx.staffId]);
 if(!shift)throw new ConflictException('Open a shift on this till first');
 const items=await q.query('SELECT name,sum(amount-tip)::int AS amount,sum(tip)::int AS tips FROM tenders WHERE shift_id=$1 GROUP BY name',[shift.id]);
 if(body.action==='close')await q.query('UPDATE banking_shifts SET closed_at=now() WHERE id=$1',[shift.id]);
 return {id:shift.id,openedAt:shift.opened_at,closed:body.action==='close',items};
 });
 }
 @Get('SubLogin')
 @AllowTokens('user')
 async users(@Ctx() ctx:AuthContext){
 if(!ctx.isOwner)throw new ForbiddenException('Owner required');
 return (await this.db.query('SELECT id,email,name,role_id,is_active,site_id FROM users WHERE business_id=$1 AND NOT is_owner ORDER BY email',[ctx.businessId])).map(r=>toApi(r));
 }
 @Post('SubLogin')
 @AllowTokens('user')
 create(@Ctx() ctx:AuthContext,@Body() body:Row){return this.save(ctx,body)}
 @Put('SubLogin/:id')
 @AllowTokens('user')
 update(@Ctx() ctx:AuthContext,@Param('id') id:string,@Body() body:Row){return this.save(ctx,body,id)}
 private save(ctx:AuthContext,b:Row,id?:string){
 if(!ctx.isOwner)throw new ForbiddenException('Owner required');
 return this.db.tx(async q=>{
 await q.query('SELECT id FROM businesses WHERE id=$1 FOR UPDATE',[ctx.businessId]);
 const [prev]=id?await q.query('SELECT * FROM users WHERE id=$1 AND business_id=$2 AND NOT is_owner',[isUuid(id)?id:null,ctx.businessId]):[];
 if(id&&!prev)throw new BadRequestException('Invalid sub-login');
 const enabled=b.isActive??prev?.is_active??true;
 if(typeof enabled!=='boolean')throw new BadRequestException('Invalid account status');
 if(enabled&&!prev?.is_active){
 const [limit]=await q.query("SELECT (SELECT count(*) FROM devices WHERE business_id=$1 AND is_enabled AND licence_status='bound')*2+1 AS allowed,(SELECT count(*) FROM users WHERE business_id=$1 AND NOT is_owner AND is_active) AS used",[ctx.businessId]);
 if(Number(limit.used)>=Number(limit.allowed))throw new ConflictException('Sub-login limit reached');
 }
 const email=String(b.email??prev?.email??'').trim().toLowerCase();
 const role=b.roleId??prev?.role_id;
 if(!/^\S+@\S+\.\S+$/.test(email)||!isUuid(role)||!(await q.query("SELECT id FROM roles WHERE id=$1 AND business_id=$2 AND permissions->>'canAccessBackOffice'='true'",[role,ctx.businessId])).length)throw new BadRequestException('Valid email and Back Office role required');
 if((!prev||b.password)&&(typeof b.password!=='string'||b.password.length<8))throw new BadRequestException('Use at least 8 characters');
 if((await q.query('SELECT id FROM users WHERE lower(email)=$1 AND id IS DISTINCT FROM $2::uuid',[email,id??null])).length)throw new ConflictException('Email already registered');
 const args=[ctx.businessId,email,b.name??prev?.name??null,role,b.password?hashSecret(b.password):prev.password_hash,enabled];
 const [user]=id?await q.query('UPDATE users SET email=$2,name=$3,role_id=$4,password_hash=$5,is_active=$6 WHERE business_id=$1 AND id=$7 RETURNING id',[...args,id]):await q.query('INSERT INTO users(business_id,email,name,role_id,password_hash,is_active) VALUES($1,$2,$3,$4,$5,$6) RETURNING id',args);
 if(b.siteId!==undefined){
 if(b.siteId&&(!isUuid(b.siteId)||!(await q.query('SELECT id FROM locations WHERE business_id=$1 AND id=$2',[ctx.businessId,b.siteId])).length))throw new BadRequestException('Invalid location')
 await q.query('UPDATE users SET site_id=$1 WHERE business_id=$2 AND id=$3',[b.siteId||null,ctx.businessId,user.id])
 }
 return user;
 });
 }
}
import {BadRequestException,Body,ConflictException,Controller,ForbiddenException,Get,NotFoundException,Param,Post} from '@nestjs/common';
import {AllowTokens,Ctx,type AuthContext,Public,RequirePermission} from '../auth/auth-context.js';
import {DatabaseService,type Row} from '../database/database.service.js';
import {isUuid,toApi} from '../common/entity.js';
import {SalesService} from './sales.service.js';
import {AuditService} from '../audit/audit.service.js';

@Controller('v1')
export class PaymentTools{
 constructor(private readonly sales:SalesService,private readonly db:DatabaseService,private readonly audit:AuditService){}
 @Post('transactions/:id/hold-card')
 @AllowTokens('staff')
 @RequirePermission('canAccessTill')
 async hold(@Ctx() ctx:AuthContext,@Param('id') id:string,@Body() body:Row){
 if(!isUuid(id)||!Number.isSafeInteger(body.amount)||body.amount<1||!/^hold_[a-f0-9-]{36}$/.test(body.reference)||!/^[-\w]{1,100}$/.test(body.terminalId))throw new BadRequestException('Invalid terminal hold');
 const [t]=await this.db.query("UPDATE transactions SET hold_amount=$1,hold_reference=$2,hold_terminal=$3 WHERE id=$4 AND business_id=$5 AND device_id=$6 AND hold_reference IS NULL AND paid=0 AND status IN ('open','ordered','held') RETURNING id",[body.amount,body.reference,body.terminalId,id,ctx.businessId,ctx.deviceId]);
 if(!t)throw new ConflictException('Order already has a card or is not open on this till');
 await this.audit.log(ctx,{action:'card.hold',entity:'transaction',entityId:id,after:{amount:body.amount}});
 return {id};
 }
 @Public()
 @Post('feedback/:token')
 async feedback(@Param('token')token:string,@Body()b:Row){
 if(!Number.isInteger(b.stars)||b.stars<1||b.stars>5||typeof b.review!=='string'||b.review.length>500)throw new BadRequestException('Choose a rating and at most 500 characters')
 const [r]=await this.db.query("UPDATE transactions t SET satisfaction=$1,review=$2 FROM businesses b WHERE t.business_id=b.id AND t.review_token=$3 AND t.status='completed' AND t.satisfaction IS NULL AND b.receipt_settings->>'feedbackQr'='true' RETURNING b.receipt_settings->>'reviewUrl' AS url",[b.stars,b.review.trim(),isUuid(token)?token:null])
 if(!r)throw new ConflictException('Feedback unavailable or already submitted')
 return {url:r.url?.startsWith('https://')?r.url:null}
 }
 @Post('transactions/:id/rating')
 @AllowTokens('staff')
 @RequirePermission('canAccessTill')
 async rating(@Ctx() ctx:AuthContext,@Param('id') id:string,@Body() b:Row){
 if(!Number.isInteger(b.stars)||b.stars<1||b.stars>5)throw new BadRequestException('Choose 1 to 5 stars')
 const [r]=await this.db.query("UPDATE transactions SET satisfaction=$1 WHERE business_id=$2 AND device_id=$3 AND id=$4 AND status='completed' AND satisfaction IS NULL RETURNING id",[b.stars,ctx.businessId,ctx.deviceId,isUuid(id)?id:null])
 if(!r)throw new ConflictException('Sale unavailable or already rated')
 return r
 }
 @Get('Outbox')
 @RequirePermission('canAccessBackOffice')
 async messages(@Ctx() ctx:AuthContext){
 return (await this.db.query('SELECT id,kind,channel,recipient,created_at FROM message_outbox WHERE business_id=$1 ORDER BY created_at DESC LIMIT 500',[ctx.businessId])).map(r=>toApi(r));
 }
 @Post('PurchaseOrder/:id/Email')
 @RequirePermission('canAccessBackOffice')
 async email(@Ctx() ctx:AuthContext,@Param('id') id:string){
 const [queued]=await this.db.query(`INSERT INTO message_outbox(business_id,channel,recipient,kind,payload)
 SELECT d.business_id,'email',s.email_address,'purchase order',to_jsonb(d) FROM stock_documents d JOIN suppliers s ON s.id=d.supplier_id
 WHERE d.business_id=$1 AND d.id=$2 AND d.kind='purchase_order' AND d.status='sent' AND s.email_address LIKE '%@%' RETURNING id`,[ctx.businessId,id]);
 if(!queued)throw new BadRequestException('Generate order and check supplier email');
 return queued;
 }
 private simulator(){
 if(process.env.NODE_ENV==='production')throw new ForbiddenException('Live payments require an SMS verification and payments provider');
 }
 @Post('transactions/:id/table-link')
 @AllowTokens('staff')
 @RequirePermission('canAccessTill')
 async bill(@Ctx() ctx:AuthContext,@Param('id') id:string){
 this.simulator()
 const [link]=await this.db.query(`INSERT INTO payment_links(business_id,description,amount,expires_at,transaction_id,table_id,staff_id)
 SELECT t.business_id,'Bill for table '||s.name,t.total-t.paid,now()+interval '15 minutes',t.id,s.id,$4
 FROM transactions t JOIN seating_tables s ON s.id=t.table_id WHERE t.id=$1 AND t.business_id=$2 AND t.device_id=$3 AND t.total>t.paid AND t.status IN ('open','ordered','held') AND t.hold_reference IS NULL RETURNING id`,[isUuid(id)?id:null,ctx.businessId,ctx.deviceId,ctx.staffId])
 if(!link)throw new ConflictException('Choose an open table bill on this till')
 return link
 }
 @Get('PaymentLink')
 @AllowTokens('user')
 async links(@Ctx() ctx:AuthContext){
 this.simulator();
 if(!ctx.isOwner)throw new ForbiddenException();
 return (await this.db.query('SELECT * FROM payment_links WHERE business_id=$1 ORDER BY created_at DESC',[ctx.businessId])).map(r=>toApi(r));
 }
 @Post('PaymentLink')
 @AllowTokens('user')
 async create(@Ctx() ctx:AuthContext,@Body() b:Row){
 this.simulator();
 if(!ctx.isOwner)throw new ForbiddenException();
 if(!Number.isSafeInteger(b.amount)||b.amount<=0||typeof b.description!=='string'||!b.description.trim()||b.description.length>150||!Number.isFinite(Date.parse(b.expiresAt))||Date.parse(b.expiresAt)<=Date.now())throw new BadRequestException('Amount, description and future expiry required');
 const [r]=await this.db.query('INSERT INTO payment_links(business_id,description,amount,expires_at) VALUES($1,$2,$3,$4) RETURNING id',[ctx.businessId,b.description,b.amount,b.expiresAt]);
 return r;
 }
 @Public()
 @Get('link/:id')
 async preview(@Param('id') id:string){
 this.simulator();
 const [r]=await this.db.query('SELECT b.name,b.currency,l.amount,l.description,l.expires_at FROM payment_links l JOIN businesses b ON b.id=l.business_id WHERE l.id=$1 AND expires_at>now() AND simulated_at IS NULL',[isUuid(id)?id:null]);
 if(!r)throw new NotFoundException('Expired or used link');
 return toApi(r);
 }
 @Public()
 @Post('link/:id/simulate')
 async simulate(@Param('id') id:string){
 this.simulator();
 const [bill]=await this.db.query(`SELECT l.*,t.device_id,t.location_id,tt.id AS tender_id FROM payment_links l JOIN transactions t ON l.transaction_id=t.id JOIN tender_types tt ON tt.business_id=l.business_id AND tt.is_integrated AND tt.is_enabled AND tt.classification='card' WHERE l.id=$1 AND l.expires_at>now() AND l.simulated_at IS NULL LIMIT 1`,[isUuid(id)?id:null])
 if(bill){
 await this.sales.pay({type:'staff',businessId:bill.business_id,staffId:bill.staff_id,deviceId:bill.device_id,locationId:bill.location_id,permissions:{}},bill.transaction_id,{amount:bill.amount,tenderTypeId:bill.tender_id,provider:'table-simulator',providerRef:id},id)
 return {simulated:true}
 }
 const [r]=await this.db.query('UPDATE payment_links SET simulated_at=now() WHERE transaction_id IS NULL AND id=$1 AND expires_at>now() AND simulated_at IS NULL RETURNING id',[isUuid(id)?id:null]);
 if(!r)throw new ConflictException('Expired or used link');
 return {simulated:true};
 }
}
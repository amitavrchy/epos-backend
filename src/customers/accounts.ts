import {BadRequestException,Body,ConflictException,Controller,Param,Post} from '@nestjs/common';
import {randomUUID} from 'node:crypto';
import {AllowTokens,Ctx,RequirePermission,type AuthContext} from '../auth/auth-context.js';
import {isUuid} from '../common/entity.js';
import {DatabaseService,type Queryable,type Row} from '../database/database.service.js';
import {AuditService} from '../audit/audit.service.js';

export async function accountTender(q:Queryable,t:Row,kind:string,amount:number,code?:string){
 const [biz]=await q.query('SELECT * FROM businesses WHERE id=$1',[t.business_id]);
 if(kind==='voucher'){
 if(!t.customer_id||amount===0)throw new BadRequestException('Select the voucher customer')
 const [customer]=await q.query('UPDATE customers SET voucher_balance=voucher_balance-$1 WHERE business_id=$2 AND id=$3 AND voucher_balance>=$1 RETURNING voucher_balance',[amount,t.business_id,t.customer_id])
 if(!customer)throw new ConflictException('Insufficient voucher credit')
 return {balance:customer.voucher_balance}
 }
 if(kind==='gift'){
 if(amount<=0||!code)throw new BadRequestException('Enter a gift card code and positive amount')
 const [card]=await q.query('UPDATE gift_cards SET balance=balance-$1 WHERE business_id=$2 AND barcode=$3 AND NOT revoked AND balance>=$1 RETURNING balance',[amount,t.business_id,code])
 if(!card)throw new ConflictException('Invalid card or insufficient funds')
 return {balance:card.balance,barcode:'…'+code.slice(-4)}
 }
 if(kind==='credit'){
  if(amount<=0||!t.customer_id)throw new BadRequestException('Select a customer with available credit');
  const [customer]=await q.query('UPDATE customers SET current_balance=current_balance+$1 WHERE id=$2 AND business_id=$3 AND max_credit-current_balance >= $1 RETURNING id',[amount,t.customer_id,t.business_id]);
  if(!customer)throw new ConflictException('Credit limit exceeded');
  return {};
 }
 if(!biz.loyalty_enabled)throw new BadRequestException('Enable Loyalty first');
 if(kind==='points'){
   const points=amount/biz.point_value;
   if(!Number.isInteger(points)||points<Math.max(1,biz.minimum_points)||!t.customer_id)throw new BadRequestException('Select a customer and use whole points above the minimum');
   const [customer]=await q.query('UPDATE customers SET current_points=current_points-$1 WHERE id=$2 AND business_id=$3 AND current_points >= $1 RETURNING id',[points,t.customer_id,t.business_id]);
   if(!customer)throw new ConflictException('Insufficient points');
   return {};
 }
 if(kind!=='note'||amount===0)throw new BadRequestException('Invalid account tender');
 if(amount<0){
   const barcode='CN'+randomUUID().replaceAll('-','');
   await q.query('INSERT INTO credit_notes(business_id,barcode,balance) VALUES($1,$2,$3)',[t.business_id,barcode,-amount]);
   return {barcode,balance:-amount};
 }
 const [note]=await q.query('UPDATE credit_notes SET balance=balance-$1 WHERE business_id=$2 AND barcode=$3 AND balance >= $1 RETURNING barcode,balance',[amount,t.business_id,code??'']);
 if(!note)throw new ConflictException('Invalid credit note or insufficient balance');
 return note;
}

export async function rewards(q:Queryable,t:Row){
 const [b]=await q.query('SELECT currency,loyalty_enabled FROM businesses WHERE id=$1',[t.business_id])
 const items=await q.query("SELECT * FROM transaction_items WHERE transaction_id=$1 AND status='active' AND (gift_card OR minutes<>0) ORDER BY id",[t.id])
 for(const item of items){
 if(item.gift_card){
 if(!['GBP','USD','AUD'].includes(b.currency)||Math.abs(Number(item.quantity))!==1)throw new BadRequestException('Gift cards require one unit per line and a pilot currency')
 if(item.quantity>0){
 if(item.line_total<=0||(await q.query("SELECT 1 FROM tenders WHERE transaction_id=$1 AND account_kind IS NOT NULL",[t.id])).length)throw new BadRequestException('Gift cards require positive value and direct payment')
 const barcode='GC'+randomUUID().replaceAll('-','')
 await q.query('INSERT INTO gift_cards(business_id,item_id,barcode,issued,balance) VALUES($1,$2,$3,$4,$4)',[t.business_id,item.id,barcode,item.line_total])
 }else{
 const [cancel]=await q.query('UPDATE gift_cards SET revoked=true,balance=0 WHERE item_id=$1 AND business_id=$2 AND balance=issued AND NOT revoked RETURNING item_id',[item.original_item_id,t.business_id])
 if(!cancel)throw new ConflictException('Only an unused original gift card can be refunded')
 }
 }
 if(item.minutes){
 const amount=Number(item.quantity)*item.minutes
 if(!Number.isSafeInteger(amount)||!t.customer_id)throw new BadRequestException('Minute bundles need whole minutes and a customer')
 if(amount<0&&!(await q.query('SELECT 1 FROM transaction_items i JOIN transactions x ON x.id=i.transaction_id WHERE i.id=$1 AND x.customer_id=$2 AND x.business_id=$3',[item.original_item_id,t.customer_id,t.business_id])).length)throw new ConflictException('Use the original customer')
 const [customer]=await q.query('UPDATE customers SET minutes=minutes+$1 WHERE id=$2 AND business_id=$3 AND minutes+$1>=0 RETURNING id',[amount,t.customer_id,t.business_id])
 if(!customer)throw new ConflictException('Minutes already used')
 }
 }
 if(b.loyalty_enabled&&t.customer_id&&t.total>0&&!items.some(i=>i.gift_card)){
 await q.query('UPDATE customers SET stamps=stamps+1 WHERE id=$1 AND business_id=$2',[t.customer_id,t.business_id])
 }
}

// Snapshot rewards once at settlement, including receipts claimed at a later date.
export async function earn(q:Queryable,t:Row){
 const [b]=await q.query('SELECT * FROM businesses WHERE id=$1',[t.business_id]);
 if(!b.loyalty_enabled||t.total<=0)return;
 const [r]=await q.query(`SELECT coalesce(sum(i.line_total) FILTER(WHERE p.loyalty_points IS NULL),0) AS spend,
 coalesce(sum(i.quantity*p.loyalty_points),0) AS fixed FROM transaction_items i JOIN products p ON p.id=i.product_id
 WHERE i.transaction_id=$1 AND i.status='active' AND NOT p.exclude_from_loyalty AND NOT i.gift_card`,[t.id]);
 const [spent]=await q.query("SELECT coalesce(sum(amount),0) AS amount FROM tenders WHERE transaction_id=$1 AND account_kind='points'",[t.id]);
 const units=Math.max(0,Math.min(t.total,Number(r.spend))-Number(spent.amount))/b.qualifying_spend;
 const points=Math.max(0,Math.floor(Number(r.fixed)+(b.pro_rata?units:Math.floor(units))*b.points_per_spend));
 await q.query('UPDATE transactions SET earned_points=$2,points_customer_id=$3 WHERE id=$1',[t.id,points,t.customer_id]);
 if(t.customer_id)await q.query('UPDATE customers SET current_points=current_points+$1 WHERE id=$2 AND business_id=$3',[points,t.customer_id,t.business_id]);
}

@Controller('v1')
export class AccountController{
 constructor(private readonly db:DatabaseService,private readonly audit:AuditService){}
 @Post('GiftCard/balance')
 @AllowTokens('staff')
 @RequirePermission('canAccessTill')
 async card(@Ctx()ctx:AuthContext,@Body()body:Row){
 const [r]=await this.db.query('SELECT balance,issued FROM gift_cards WHERE business_id=$1 AND barcode=$2 AND NOT revoked',[ctx.businessId,body.code])
 if(!r)throw new BadRequestException('Gift card unavailable')
 return r
 }
 @Post('Customer/:id/minutes')
 @AllowTokens('staff')
 @RequirePermission('canAccessCustomers')
 async minutes(@Ctx()ctx:AuthContext,@Param('id')id:string,@Body()b:Row){
 if(!isUuid(id)||!isUuid(b.reference)||!Number.isSafeInteger(b.amount)||b.amount<1)throw new BadRequestException('Enter whole minutes')
 return this.db.tx(async q=>{
 const [customer]=await q.query('SELECT minutes FROM customers WHERE business_id=$1 AND id=$2 FOR UPDATE',[ctx.businessId,id])
 if(!customer)throw new BadRequestException('Customer unavailable')
 const [used]=await q.query('INSERT INTO minute_usage(business_id,id,customer_id,staff_id,amount) VALUES($1,$2,$3,$4,$5) ON CONFLICT DO NOTHING RETURNING id',[ctx.businessId,b.reference,id,ctx.staffId,b.amount])
 if(!used)throw new ConflictException('Duplicate session')
 if(customer.minutes<b.amount)throw new ConflictException('Insufficient minutes')
 await q.query('UPDATE customers SET minutes=minutes-$1 WHERE id=$2',[b.amount,id])
 return {minutes:customer.minutes-b.amount}
 })
 }
 @Post('CustomerPoints/transaction')
 @RequirePermission('canAccessCustomers','canAccessBackOffice')
 claim(@Ctx() ctx:AuthContext,@Body() body:{barcode:string;customerId:string}){
 return this.db.tx(async q=>{
 if(!isUuid(body?.customerId))throw new BadRequestException('Customer required');
 const [t]=await q.query(`UPDATE transactions SET points_customer_id=$1 WHERE barcode=$2 AND business_id=$3 AND status='completed' AND points_customer_id IS NULL AND earned_points>0 AND EXISTS(SELECT 1 FROM customers WHERE id=$1 AND business_id=$3) AND EXISTS(SELECT 1 FROM businesses WHERE id=$3 AND loyalty_enabled) RETURNING id,earned_points`,[body.customerId,body.barcode,ctx.businessId]);
 if(!t)throw new ConflictException('Receipt unavailable or points already claimed');
 await q.query('UPDATE customers SET current_points=current_points+$1 WHERE id=$2',[t.earned_points,body.customerId]);
 await this.audit.log(ctx,{action:'points.claim',entity:'customer',entityId:body.customerId,after:t},q);
 return {points:t.earned_points};
 });
 }

 @Post('Customer/:id/Repay')
 @AllowTokens('staff')
 @RequirePermission('canAccessCustomers')
 repay(@Ctx() ctx:AuthContext,@Param('id') id:string,@Body() body:{amount:number;reference:string}){
 if(!isUuid(id)||!Number.isSafeInteger(body?.amount)||body.amount<=0||!isUuid(body.reference))throw new BadRequestException('Valid customer, payment and reference required');
 return this.db.tx(async q=>{
 const [day]=await q.query("SELECT id FROM end_of_days WHERE business_id=$1 AND device_id=$2 AND status='open' FOR UPDATE",[ctx.businessId,ctx.deviceId]);
 if(!day)throw new ConflictException('Open the till first');
 const [saved]=await q.query('INSERT INTO repayments(business_id,customer_id,end_of_day_id,staff_id,amount,reference) SELECT $1,id,$3,$4,$5,$6 FROM customers WHERE id=$2 AND business_id=$1 ON CONFLICT DO NOTHING RETURNING id',[ctx.businessId,id,day.id,ctx.staffId,body.amount,body.reference]);
 if(!saved)throw new ConflictException('Unknown customer or duplicate repayment');
 const [c]=await q.query('UPDATE customers SET current_balance=current_balance-$1 WHERE id=$2 AND business_id=$3 AND current_balance>=$1 RETURNING current_balance',[body.amount,id,ctx.businessId]);
 if(!c) throw new ConflictException('Amount exceeds outstanding balance');
 await this.audit.log(ctx,{action:'credit.repay',entity:'customer',entityId:id,after:body},q);
 return {balance:c.current_balance};
 });
 }
}

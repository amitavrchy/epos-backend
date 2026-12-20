import {BadRequestException,Body,ConflictException,Controller,Get,Module,NotFoundException,Param,Post,Put} from '@nestjs/common';
import {Public,RequirePermission,type AuthContext,Ctx} from '../auth/auth-context.js';
import {DatabaseService,type Row,type Queryable} from '../database/database.service.js';
import {crudController} from '../common/crud.controller.js';
import {LocationDef} from '../common/entities.js';
import {toApi,isUuid} from '../common/entity.js';
import {applyStockChange} from '../inventory/stock.js';
import {calculateBasket} from '../sales/calc.js';

const store=crudController({
 path:'v1/Storefront',refs:{locationId:LocationDef},readTokens:['user'],readPermission:['canAccessBackOffice'],
 def:{name:'storefront',table:'storefronts',orderBy:'title',fields:{
 locationId:{type:'uuid',required:true,immutable:true},title:{type:'string',required:true,max:120},description:{type:'string',max:500},colour:{type:'colour'},isEnabled:{type:'bool'},
 deliveryFee:{type:'money',min:0},minimumOrder:{type:'money',min:0},radiusKm:{type:'number',min:0.1,max:1000},latitude:{type:'number',min:-90,max:90},longitude:{type:'number',min:-180,max:180},
 logoUrl:{type:'string',max:1000},coverUrl:{type:'string',max:1000},tagline:{type:'string',max:140},gallery:{type:'string',max:6000},darkTheme:{type:'bool'},
 servicePrice:{type:'money',min:0},deposit:{type:'money',min:0},capacity:{type:'int',min:1,max:1000},productLimit:{type:'int',min:1,max:5000},categoryIds:{type:'uuid[]'}
 }},
 beforeSave:async (h,ctx,body,existing)=>{
 const v={...existing,...body};
 const urls=[v.logoUrl,v.coverUrl,...(v.gallery||'').split(/\s+/)].filter(Boolean)
 if(urls.length>10||urls.some(u=>!/^https:\/\/[^\s"()]+$/.test(u)))throw new BadRequestException('Supply HTTPS images, up to 10 in total')
 if(Number(v.deposit??0)>Number(v.servicePrice??0))throw new BadRequestException('Deposit cannot exceed service price');
 if(v.radiusKm!=null&&(v.latitude==null||v.longitude==null))throw new BadRequestException('Set the store coordinates for delivery');
 if(v.categoryIds?.length){
 const [r]=await h.q.query('SELECT count(*)::int AS n FROM categories WHERE business_id=$1 AND id=ANY($2)',[ctx.businessId,v.categoryIds]);
 if(r.n!==v.categoryIds.length)throw new BadRequestException('Invalid category list');
 }
 }
});
function distance(s:Row,lat:number,lon:number){
 if(!Number.isFinite(lat)||!Number.isFinite(lon)||Math.abs(lat)>90||Math.abs(lon)>180)throw new BadRequestException('Delivery coordinates required');
 const r=Math.PI/180;
 const h=Math.sin((lat-s.latitude)*r/2)**2+Math.cos(lat*r)*Math.cos(s.latitude*r)*Math.sin((lon-s.longitude)*r/2)**2;
 return 12742*Math.asin(Math.sqrt(Math.min(1,h)));
}
@Controller('v1')
export class OnlineController{
 constructor(private readonly db:DatabaseService){}
 private async lookup(q:Queryable,id:string,lock=false){
 const [s]=await q.query("SELECT s.*,b.currency FROM storefronts s JOIN businesses b ON b.id=s.business_id WHERE s.id=$1 AND s.is_enabled AND b.status='active'"+(lock?' FOR UPDATE OF s':''),[isUuid(id)?id:null]);
 if(!s)throw new NotFoundException('Store unavailable');
 return s;
 }
 @Post('Storefront/:id/Sync')
 @RequirePermission('canAccessBackOffice')
 async sync(@Ctx() ctx:AuthContext,@Param('id') id:string){
 const [s]=await this.db.query(`UPDATE storefronts s SET product_ids=ARRAY(SELECT p.id FROM products p WHERE p.business_id=s.business_id AND p.sell_on_web AND NOT p.is_archived AND p.product_type='standard' AND p.category_id IS NOT NULL AND NOT p.is_variable_price AND p.master_product_id IS NULL ORDER BY p.sort_position,p.name LIMIT s.product_limit) WHERE s.business_id=$1 AND s.id=$2 RETURNING product_ids`,[ctx.businessId,isUuid(id)?id:null]);
 if(!s)throw new NotFoundException();
 return {count:s.product_ids.length};
 }
 private async products(q:Queryable,s:Row){
 const rows=await q.query(`SELECT p.id,p.name,p.description,p.sale_price,p.is_sale_price_inc_tax,p.track_stock,c.name AS category,ps.current_stock,
 coalesce((SELECT jsonb_agg(jsonb_build_object('name',tr.name,'percentage',tr.percentage)) FROM tax_rates tr WHERE tr.id=ANY(tg.tax_rate_ids) AND NOT tr.is_deleted),'[]') AS rates
 FROM products p JOIN categories c ON c.id=p.category_id LEFT JOIN tax_groups tg ON tg.id=p.sale_tax_group_id LEFT JOIN product_stock ps ON ps.product_id=p.id AND ps.location_id=$2
 WHERE p.business_id=$1 AND p.id=ANY($3) AND p.sell_on_web AND NOT p.is_archived AND NOT p.is_variable_price AND p.master_product_id IS NULL AND greatest(coalesce(p.age_restriction,0),coalesce(c.age_restriction,0))=0
 AND NOT EXISTS(SELECT 1 FROM product_unavailable u WHERE u.location_id=$2 AND u.product_id=p.id)
 ORDER BY array_position($4::uuid[],p.category_id),p.sort_position,p.name LIMIT $5`,[s.business_id,s.location_id,s.product_ids,s.category_ids,s.product_limit]);
 return rows.map(p=>{
 const price=calculateBasket([{key:p.id,unitPrice:p.sale_price,quantity:1,priceIncTax:p.is_sale_price_inc_tax,taxRates:p.rates}]).total;
 return {id:p.id,name:p.name,description:p.description,category:p.category,price:price/100,available:!p.track_stock||Number(p.current_stock)>0,track:p.track_stock,rates:p.rates};
 });
 }
 @Public()
 @Get('shop/:id')
 async menu(@Param('id') id:string){
 const s=await this.lookup(this.db,id);
 const items=await this.products(this.db,s);
 return {id,title:s.title,logoUrl:s.logo_url,coverUrl:s.cover_url,tagline:s.tagline,darkTheme:s.dark_theme,gallery:(s.gallery||'').split(/\s+/).filter(Boolean),description:s.description,colour:s.colour,currency:s.currency,deliveryFee:s.delivery_fee/100,minimumOrder:s.minimum_order/100,radiusKm:Number(s.radius_km),servicePrice:s.service_price/100,deposit:s.deposit/100,menu:items.map(({track:_t,rates:_r,...p})=>p)};
 }
 @Public()
 @Post('shop/:id/orders')
 order(@Param('id') id:string,@Body() body:Row){
 return this.place(id,body)
 }
 place(id:string,body:Row,partner?:{name:string;reference:string;business:string}){
 return this.db.tx(async q=>{
 const s=await this.lookup(q,id,true);
 if(partner){
 if(partner.business!==s.business_id)throw new NotFoundException()
 const [previous]=await q.query('SELECT id AS reference,status,total FROM web_orders WHERE store_id=$1 AND source=$2 AND external_id=$3',[id,partner.name,partner.reference])
 if(previous)return previous
 }
 const kiosk=body.kiosk===true&&body.fulfilment==='collection'&&!partner
 const {fulfilment,items}=body
 const customer=kiosk?{name:'Kiosk',phone:''}:body.customer
 const slot=kiosk?new Date(Math.ceil((Date.now()+300000)/1800000)*1800000).toISOString():body.slot
 if(!['booking','delivery','collection','table'].includes(fulfilment)||typeof customer?.name!=='string'||!customer.name.trim()||customer.name.length>100||typeof customer.phone!=='string'||!kiosk&&!/^[-+() 0-9]{5,25}$/.test(customer.phone))throw new BadRequestException('Check contact details and order type');
 if(fulfilment!=='table'&&(!Number.isFinite(Date.parse(slot))||Date.parse(slot)<Date.now()||Date.parse(slot)>Date.now()+366*86400000||Date.parse(slot)%1800000!==0))throw new BadRequestException('Choose a future half-hour slot');
 const booking=fulfilment==='booking';
 const lines:Row[]=[];
 let status='new',total=0,fee=0;
 if(booking){
 if(!Number.isInteger(body.covers)||body.covers<1||body.covers>s.capacity)throw new BadRequestException('Check party size');
 const [used]=await q.query("SELECT coalesce(sum(covers),0) AS n FROM web_orders WHERE store_id=$1 AND slot=$2 AND status='confirmed'",[id,slot]);
 status=Number(used.n)+body.covers>s.capacity?'waitlist':'confirmed';
 total=s.service_price;
 }else{
 if(fulfilment==='table'&&(!isUuid(body.tableId)||!(await q.query('SELECT t.id FROM seating_tables t JOIN seating_areas a ON a.id=t.seating_area_id WHERE t.id=$1 AND a.location_id=$2',[body.tableId,s.location_id])).length))throw new BadRequestException('Unknown table');
 if(!Array.isArray(items)||!items.length||items.length>100||new Set(items.map(i=>i?.productId)).size!==items.length)throw new BadRequestException('Invalid basket');
 const menu=await this.products(q,s);
 for(const i of items){
 const p=menu.find(p=>p.id===i?.productId);
 if(!p||!p.available||!Number.isInteger(i.quantity)||i.quantity<1||i.quantity>100)throw new ConflictException('Item unavailable or invalid quantity');
 if(p.track){
 const [stock]=await q.query('SELECT current_stock FROM product_stock WHERE product_id=$1 AND location_id=$2 FOR UPDATE',[p.id,s.location_id]);
 if(Number(stock?.current_stock??0)<i.quantity)throw new ConflictException(p.name+' has insufficient stock');
 }
 lines.push({...p,quantity:i.quantity,unitPrice:Math.round(p.price*100)});
 total+=Math.round(p.price*100)*i.quantity;
 }
 if(fulfilment==='delivery'){
 if(!s.radius_km||typeof customer.address!=='string'||!customer.address.trim()||distance(s,body.latitude,body.longitude)>Number(s.radius_km)||total<s.minimum_order)throw new BadRequestException('Check address, delivery radius and minimum order');
 fee=s.delivery_fee;
 total+=fee;
 }
 if(body.total!==total)throw new ConflictException('Prices changed. Refresh and review your order.');
 }
 const [order]=await q.query(`INSERT INTO web_orders(business_id,store_id,customer_name,phone,address,fulfilment,slot,table_id,covers,lines,total,delivery_fee,deposit,status) VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::text::jsonb,$11,$12,$13,$14) RETURNING id`,[s.business_id,id,customer.name.trim(),customer.phone,fulfilment==='delivery'?customer.address:null,fulfilment,fulfilment==='table'?null:slot,fulfilment==='table'?body.tableId:null,booking?body.covers:null,JSON.stringify(lines),total,fee,booking?s.deposit:0,status]);
 if(partner||kiosk)await q.query('UPDATE web_orders SET source=$1,external_id=$2 WHERE id=$3',[partner?.name??'Kiosk',partner?.reference??null,order.id])
 for(const l of lines)if(l.track)await applyStockChange(q,{businessId:s.business_id,locationId:s.location_id,productId:l.id,qtyChange:-l.quantity,reason:'sale',refType:'web_order',refId:order.id});
 return {reference:order.id,status,total};
 });
 }
 @Get('WebOrders')
 @RequirePermission('canAccessBackOffice','canAccessTillAdminOptions')
 async orders(@Ctx() ctx:AuthContext){
 return (await this.db.query('SELECT w.*,s.location_id,s.title,t.name AS table_name FROM web_orders w JOIN storefronts s ON s.id=w.store_id LEFT JOIN seating_tables t ON t.id=w.table_id WHERE w.business_id=$1 AND ($2::uuid IS NULL OR s.location_id=$2) ORDER BY w.created_at DESC LIMIT 500',[ctx.businessId,ctx.locationId??null])).map(r=>toApi(r));
 }
 @Put('WebOrders/:id')
 @RequirePermission('canAccessBackOffice','canAccessTillAdminOptions')
 async update(@Ctx() ctx:AuthContext,@Param('id') id:string,@Body() body:Row){
 return this.db.tx(async q=>{
 const [o]=await q.query('SELECT w.*,s.location_id FROM web_orders w JOIN storefronts s ON s.id=w.store_id WHERE w.id=$1 AND w.business_id=$2 AND ($3::uuid IS NULL OR s.location_id=$3) FOR UPDATE',[isUuid(id)?id:null,ctx.businessId,ctx.locationId??null]);
 if(!o||['cancelled','fulfilled'].includes(o.status))throw new ConflictException('Order unavailable');
 if(o.fulfilment==='booking'&&body.status==='confirmed'){
   if(!isUuid(body.tableId)||Date.parse(o.slot)<Date.now())throw new BadRequestException('Choose a table for a future booking')
   const [store]=await q.query('SELECT capacity FROM storefronts WHERE id=$1 FOR UPDATE',[o.store_id])
   const [table]=await q.query('SELECT t.seats FROM seating_tables t JOIN seating_areas a ON a.id=t.seating_area_id WHERE t.id=$1 AND a.location_id=$2',[body.tableId,o.location_id])
   const [busy]=await q.query("SELECT COALESCE(sum(covers),0) AS n,bool_or(table_id=$1) AS taken FROM web_orders WHERE id<>$2 AND store_id=$3 AND slot=$4 AND status='confirmed'",[body.tableId,id,o.store_id,o.slot])
   if(!table||table.seats<o.covers||busy.taken||Number(busy.n)+o.covers>store.capacity)throw new ConflictException('Insufficient room for this party')
   await q.query("UPDATE web_orders SET status='confirmed',table_id=$1 WHERE id=$2",[body.tableId,id])
   return {status:'confirmed'}
 }
 if(!['cancelled','fulfilled'].includes(body.status)||(body.status==='fulfilled'&&o.status==='waitlist'))throw new ConflictException('Invalid status')
 if(body.status==='cancelled')await q.query("DELETE FROM message_outbox WHERE business_id=$1 AND reference=$2",[ctx.businessId,'booking:'+id])
 if(body.status==='cancelled')for(const l of o.lines)if(l.track)await applyStockChange(q,{businessId:ctx.businessId,locationId:o.location_id,productId:l.id,qtyChange:l.quantity,reason:'void',refType:'web_order',refId:id});
 await q.query('UPDATE web_orders SET status=$1 WHERE id=$2',[body.status,id]);
 return {status:body.status};
 });
 }
}
@Module({controllers:[store,OnlineController]})
export class OnlineModule{}
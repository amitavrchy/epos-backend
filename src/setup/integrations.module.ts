import {BadRequestException,Body,Controller,ForbiddenException,Get,Headers,HttpException,Module,Param,Post,Put,Query,UnauthorizedException} from '@nestjs/common';
import {createHash,randomBytes} from 'node:crypto';
import {parse} from 'csv-parse/sync';
import {Ctx,type AuthContext,AllowTokens,RequirePermission,Public} from '../auth/auth-context.js';
import {AuditService} from '../audit/audit.service.js';
import {DatabaseService,type Row} from '../database/database.service.js';
import {crudController} from '../common/crud.controller.js';
import {EntityRepo,isUuid,toApi} from '../common/entity.js';
import {CategoryDef,CustomerDef,ProductDef,LocationDef} from '../common/entities.js';
import {applyStockChange,round3} from '../inventory/stock.js';

import {OnlineController} from '../hospitality/online.module.js'
const vendors={"delivery":["Delivery","Deliverect","Otter","FoodHub","Kayana","me&u","Mr Yum"],"booking":["OpenTable","simpleERB","Appointedd"],"commerce":["Shopify","WooCommerce","Wix Stores","Prestashop","BigCommerce","Adobe Commerce","NearSt"],"workforce":["Deputy","Workforce.com","Tanda","Fourth"],"loyalty":["Loyalzoo","LoyaltyDog"],"marketing":["Mailchimp","Local Reviews","Zapier"]}
const appCrud=crudController({path:'v1/AppInstall',readTokens:['user'],readPermission:['canAccessBackOffice'],refs:{locationId:LocationDef},def:{
 table:'installed_apps',name:'app_install',orderBy:'app',fields:{locationId:{type:'uuid',required:true,immutable:true},app:{type:'enum',required:true,immutable:true,values:['Bulk Import','QuickBooks','Xero','Sage Business Cloud','Online Store','Loyalty','Payroll','Gratuity',"Delivery","Deliverect","Otter","FoodHub","Kayana","me&u","Mr Yum","OpenTable","simpleERB","Appointedd","Shopify","WooCommerce","Wix Stores","Prestashop","BigCommerce","Adobe Commerce","NearSt","Deputy","Workforce.com","Tanda","Fourth","Loyalzoo","LoyaltyDog","Mailchimp","Local Reviews","Zapier","DAVO","Lottery","Table timer","Ticket numbering"]}}
}});
const widgets=crudController({path:'v1/Widget',readTokens:['user'],readPermission:['canAccessBackOffice'],def:{
 table:'dashboard_widgets',name:'dashboard_widget',orderBy:'created_at',fields:{name:{type:'string',required:true,max:120},reportKey:{type:'enum',required:true,values:['products','categories','tenders','locations','employees','bookkeeping','gratuities','promotions']},recipient:{type:'string',max:200},frequency:{type:'enum',values:['none','daily','weekly']}}
}});
const hookCrud=crudController({path:'v1/Webhook',readTokens:['user'],readPermission:['canAccessBackOffice'],def:{
 table:'webhooks',name:'webhook',orderBy:'name',fields:{name:{type:'string',required:true,max:120},entity:{type:'enum',required:true,values:['product','category','transaction','customer']},url:{type:'string',required:true,max:500},enabled:{type:'bool'}}
},beforeSave:async(_h,_ctx,b)=>{
 if(b.url!==undefined&&(!URL.canParse(b.url)||new URL(b.url).protocol!=='https:'))throw new BadRequestException('HTTPS webhook URL required');
}});
const digest=(s:string)=>createHash('sha256').update(s).digest('hex');

@Controller('v1')
@AllowTokens('user')
@RequirePermission('canAccessBackOffice')
class Apps{
 constructor(private readonly db:DatabaseService,private readonly audit:AuditService){}
 @Get('ApiDevice')
 async list(@Ctx() ctx:AuthContext){
 if(!ctx.isOwner)throw new ForbiddenException();
 return this.db.query('SELECT id,name,enabled,CASE WHEN usage_day=current_date THEN requests ELSE 0 END AS requests FROM api_devices WHERE business_id=$1 ORDER BY name',[ctx.businessId]);
 }
 @Post('ApiDevice')
 async create(@Ctx() ctx:AuthContext,@Body() b:Row){
 if(!ctx.isOwner)throw new ForbiddenException();
 if(typeof b.name!=='string'||!b.name.trim())throw new BadRequestException('Name required');
 const token=randomBytes(32).toString('base64url');
 const [device]=await this.db.query('INSERT INTO api_devices(business_id,name,token_hash) VALUES($1,$2,$3) RETURNING id',[ctx.businessId,b.name,digest(token)]);
 return {id:device.id,token};
 }
 @Put('ApiDevice/:id/revoke')
 async revoke(@Ctx() ctx:AuthContext,@Param('id') id:string){
 if(!ctx.isOwner)throw new ForbiddenException();
 await this.db.query('UPDATE api_devices SET enabled=false WHERE id=$1 AND business_id=$2',[id,ctx.businessId]);
 return {enabled:false};
 }
 @Get('WebhookQueue')
 async pending(@Ctx() ctx:AuthContext){
 return (await this.db.query('SELECT * FROM webhook_queue WHERE business_id=$1 ORDER BY created_at DESC LIMIT 100',[ctx.businessId])).map(r=>toApi(r));
 }
 @Post('WebhookQueue/:id/send')
 async send(@Ctx() ctx:AuthContext,@Param('id') id:string){
 if(!ctx.isOwner)throw new ForbiddenException();
 return this.db.tx(async q=>{
 const [row]=await q.query('SELECT w.url,e.* FROM webhook_queue e JOIN webhooks w ON w.id=e.hook_id WHERE e.business_id=$1 AND e.id=$2 AND w.enabled AND e.sent_at IS NULL FOR UPDATE',[ctx.businessId,id]);
 if(!row)throw new BadRequestException('No pending event');
 const url=new URL(row.url);
 if(url.protocol!=='https:'||!(process.env.WEBHOOK_TARGETS??'').split(',').includes(url.href))throw new ForbiddenException('Endpoint must be in the server WEBHOOK_TARGETS list');
 const res=await fetch(url,{method:'POST',redirect:'error',signal:AbortSignal.timeout(4000),headers:{'Content-Type':'application/json',Object:row.entity,Action:row.action,'Idempotency-Key':row.id},body:JSON.stringify({id:row.entity_id,eventId:row.id})});
 if(!res.ok)throw new HttpException('Delivery failed',502);
 await q.query('UPDATE webhook_queue SET sent_at=now() WHERE id=$1',[id]);
 return {sent:true};
 });
 }
 @Post('BulkImport')
 async bulk(@Ctx() ctx:AuthContext,@Body() b:Row){
 const sheets:Record<string,string[]>={products:['id','name','salePrice','sku','barcode','categoryId','costPrice'],stock:['id','quantity'],categories:['id','name'],customers:['id','forename','surname','emailAddress','contactNumber','cardNumber'],skus:['id','sku'],barcodes:['id','barcode']};
 if(!Object.hasOwn(sheets,b.sheet)||typeof b.csv!=='string'||!isUuid(b.locationId))throw new BadRequestException('Invalid sheet or location');
 if(!(await this.db.query("SELECT id FROM installed_apps WHERE location_id=$1 AND business_id=$2 AND app='Bulk Import'",[b.locationId,ctx.businessId])).length)throw new ForbiddenException('Install Bulk Import for this location');
 let rows:Row[];
 try{rows=parse(b.csv,{bom:true,columns:true,trim:true,skip_empty_lines:true,max_record_size:8000})}catch{throw new BadRequestException('Invalid CSV')}
 if(!rows.length||rows.length>1000||Object.keys(rows[0]).some(k=>!sheets[b.sheet].includes(k)))throw new BadRequestException('Check headers and supply 1–1000 rows');
 return this.db.tx(async q=>{
 const repo=new EntityRepo(this.db,b.sheet==='customers'?CustomerDef:b.sheet==='categories'?CategoryDef:ProductDef);
 for(const [i,row] of rows.entries()){
 const {id,...data}=row;
 if(id&&!isUuid(id))throw new BadRequestException('Invalid id at row '+(i+2));
 if(b.sheet==='stock'){
 const [p]=await q.query('SELECT product_type FROM products WHERE id=$1 AND business_id=$2 AND NOT is_archived AND track_stock',[id||null,ctx.businessId]);
 const qty=Number(data.quantity);
 if(!p||!data.quantity||!Number.isFinite(qty)||round3(qty)!==qty||(p.product_type==='standard'&&!Number.isInteger(qty)))throw new BadRequestException('Check product and stock at row '+(i+2));
 await applyStockChange(q,{businessId:ctx.businessId,productId:id,locationId:b.locationId,qtyChange:0,setTo:qty,reason:'adjustment',note:'Bulk import',userId:ctx.userId});
 }else{
 if(data.categoryId)await new EntityRepo(this.db,CategoryDef).assertExists(ctx,data.categoryId,q);
 if(b.sheet==='customers'&&!id&&!data.forename&&!data.surname)throw new BadRequestException('Customer name required');
 if(['skus','barcodes'].includes(b.sheet)&&!id)throw new BadRequestException('ID required for code updates');
 if(id)await repo.update(ctx,id,data,{},q);
 else await repo.create(ctx,data,{},q);
 }
 }
 await this.audit.log(ctx,{entity:'import',action:'import.'+b.sheet,after:{count:rows.length,locationId:b.locationId}},q);
 return {count:rows.length};
 });
 }
}

@Controller(['v4','v5'])
class PublicApi{
 constructor(private readonly db:DatabaseService){}
 private async authenticate(auth:string){
 if(!auth?.startsWith('Bearer '))throw new UnauthorizedException();
 const hash=digest(auth.slice(7));
 const [device]=await this.db.query("UPDATE api_devices d SET requests=CASE WHEN usage_day=current_date THEN requests+1 ELSE 1 END,usage_day=current_date WHERE token_hash=$1 AND enabled AND (usage_day<>current_date OR requests<5000) AND EXISTS(SELECT 1 FROM businesses b WHERE b.id=d.business_id AND b.status='active') RETURNING business_id",[hash]);
 if(!device){
 if((await this.db.query('SELECT id FROM api_devices WHERE token_hash=$1 AND enabled',[hash])).length)throw new HttpException('Daily request limit reached',429);
 throw new UnauthorizedException();
 }
 return device
 }
 private async installation(auth:string,install:string){
 const device=await this.authenticate(auth)
 const [app]=await this.db.query('SELECT i.*,s.id AS store_id FROM installed_apps i LEFT JOIN storefronts s ON s.location_id=i.location_id WHERE i.business_id=$1 AND i.id=$2',[device.business_id,isUuid(install)?install:null])
 if(!app)throw new ForbiddenException()
 return app
 }
 @Public()
 @Post('connectors/:install/orders')
 async receive(@Headers('authorization') auth:string,@Param('install') install:string,@Body() body:Row){
 const app=await this.installation(auth,install)
 const mode=body.fulfilment
 if(!app.store_id||![...vendors.delivery,...vendors.booking,...vendors.commerce].includes(app.app)
 ||(vendors.booking.includes(app.app)?mode!=='booking':!['collection','delivery'].includes(mode)))throw new ForbiddenException('Check installation and order channel')
 if(typeof body.externalId!=='string'||!body.externalId.trim()||body.externalId.length>120)throw new BadRequestException('External order ID required')
 return new OnlineController(this.db).place(app.store_id,body,{name:app.app,reference:body.externalId,business:app.business_id})
 }
 @Public()
 @Get('connectors/:install/feed')
 async feed(@Headers('authorization') auth:string,@Param('install') install:string,@Query('offset') offset?:string){
 const app=await this.installation(auth,install)
 const skip=Math.max(0,parseInt(offset??'0',10)||0)
 const params=[app.business_id,app.location_id,skip]
 let query:string
 if(vendors.workforce.includes(app.app))query='SELECT id,staff_id,started_at,ended_at,multiplier FROM clockings WHERE business_id=$1 AND location_id=$2 ORDER BY started_at,id'
 else if(vendors.loyalty.includes(app.app))query="SELECT id,customer_id,total,completed_at FROM transactions WHERE business_id=$1 AND location_id=$2 AND customer_id IS NOT NULL AND status='completed' ORDER BY completed_at,id"
 else if(vendors.marketing.includes(app.app))query=app.app==='Local Reviews'?'SELECT id,satisfaction,review FROM transactions WHERE business_id=$1 AND location_id=$2 AND satisfaction IS NOT NULL ORDER BY id':'SELECT DISTINCT c.id,c.forename,c.surname,c.email_address FROM customers c JOIN transactions t ON c.id=t.customer_id WHERE c.business_id=$1 AND t.location_id=$2 AND c.marketing_consent AND c.email_address IS NOT NULL ORDER BY c.id'
 else if(vendors.commerce.includes(app.app)||vendors.delivery.includes(app.app))query='SELECT p.id,p.name,p.sku,p.sale_price,s.current_stock FROM products p LEFT JOIN product_stock s ON s.product_id=p.id AND s.location_id=$2 WHERE p.business_id=$1 AND NOT p.is_archived AND p.sell_on_web ORDER BY p.id'
 else if(vendors.booking.includes(app.app))query="SELECT w.id,w.slot,w.covers,w.status,w.external_id FROM web_orders w JOIN storefronts s ON s.id=w.store_id WHERE w.business_id=$1 AND s.location_id=$2 AND w.fulfilment='booking' ORDER BY w.id"
 else throw new BadRequestException('No feed for this app')
 return (await this.db.query(query+' LIMIT 100 OFFSET $3',params)).map(r=>toApi(r))
 }
 @Get([':resource',':resource/:id'])
 @Public()
 async get(@Headers('authorization') auth:string,@Param('resource') resource:string,@Param('id') id:string|undefined,@Query('offset') offset?:string){
 const device=await this.authenticate(auth)
 const views:Record<string,string>={product:'SELECT id,name,sale_price,sku,barcode,category_id FROM products WHERE NOT is_archived AND',customer:'SELECT id,forename,surname,email_address FROM customers WHERE',transaction:'SELECT id,barcode,total,paid,status,completed_at FROM transactions WHERE',stock:'SELECT product_id AS id,location_id,current_stock FROM product_stock WHERE',setup:'SELECT id,name,currency,timezone FROM businesses WHERE',reports:'SELECT id,reference_code,start_time,end_time,report FROM end_of_days WHERE',category:'SELECT id,name FROM categories WHERE NOT is_deleted AND',supplier:'SELECT id,name FROM suppliers WHERE',location:'SELECT id,name FROM locations WHERE'};
 const key=resource.toLowerCase().replace(/s$/,'').replace(/^report$/,'reports');
 if(!Object.hasOwn(views,key)||(id&&!isUuid(id)))throw new BadRequestException('Unknown resource or id');
 const column=key==='stock'?'product_id':'id';
 const rows=await this.db.query(views[key]+' '+(key==='setup'?'id':'business_id')+'=$1 AND ($2::uuid IS NULL OR '+column+'=$2) ORDER BY 1 LIMIT 100 OFFSET $3',[device.business_id,id??null,Math.max(0,parseInt(offset??'0',10)||0)]);
 return rows.map(r=>toApi(r));
 }
}
@Module({controllers:[Apps,appCrud,widgets,hookCrud,PublicApi]})
export class IntegrationsModule{}
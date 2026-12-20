import {BadRequestException,Body,ConflictException,Controller,Get,NotFoundException,Param,Post,Put,Query} from '@nestjs/common';
import {Ctx,RequirePermission,type AuthContext} from '../auth/auth-context.js';
import {DatabaseService,type Row,type Queryable} from '../database/database.service.js';
import {AuditService} from '../audit/audit.service.js';
import {isUuid,toApi} from '../common/entity.js';
import {applyStockChange,round3} from './stock.js';

@Controller('v1')
export class StockDocuments {
 constructor(private readonly db:DatabaseService,private readonly audit:AuditService){}

 private async lines(q:Queryable,business:string,items:Row[],supplier?:string){
 if(!Array.isArray(items)||!items.length||items.length>500||new Set(items.map(i=>i?.productId)).size!==items.length)throw new BadRequestException('Supply 1-500 distinct products');
 const rows:Row[]=[];
 for(const i of items){
 if(!isUuid(i?.productId)||!Number.isFinite(i.quantity)||i.quantity<=0||round3(i.quantity)!==i.quantity)throw new BadRequestException('Positive quantities required (up to three decimals)');
 const [p]=await q.query('SELECT * FROM products WHERE business_id=$1 AND id=$2 AND NOT is_archived AND track_stock AND master_product_id IS NULL',[business,i.productId]);
 if(!p || (supplier && supplier!==p.supplier_id))throw new BadRequestException('Choose a stocked product for this supplier or location');
 if(p.product_type==='standard'&&!Number.isInteger(i.quantity))throw new BadRequestException('Whole units required');
 const costPrice=i.costPrice??p.cost_price;
 if(!Number.isSafeInteger(costPrice)||costPrice<0)throw new BadRequestException('Invalid cost');
 rows.push({productId:p.id,name:p.name,quantity:i.quantity,costPrice,isCostPriceIncTax:i.isCostPriceIncTax===undefined?p.is_cost_price_inc_tax:i.isCostPriceIncTax===true});
 }
 return rows.sort((a,b)=>a.productId.localeCompare(b.productId));
 }
 private async location(q:Queryable,business:string,id:string){
 if(!isUuid(id)||!(await q.query('SELECT id FROM locations WHERE id=$1 AND business_id=$2',[id,business])).length)throw new BadRequestException('Unknown location');
 }
 private async move(q:Queryable,ctx:AuthContext,doc:Row,sending=false){
 for(const item of doc.lines){
 await applyStockChange(q,{businessId:ctx.businessId,productId:item.productId,locationId:sending?doc.source_id:doc.location_id,qtyChange:item.quantity*(sending?-1:1),reason:doc.kind,refType:doc.kind,refId:doc.id,costPrice:item.costPrice,note:doc.note,userId:ctx.userId,staffId:ctx.staffId});
 if(doc.kind==='purchase_order')await q.query('UPDATE products SET cost_price=$1,is_cost_price_inc_tax=$2,updated_at=now() WHERE id=$3 AND business_id=$4',[item.costPrice,item.isCostPriceIncTax,item.productId,ctx.businessId]);
 }
 await this.audit.log(ctx,{entity:doc.kind,action:doc.kind+(sending?'.send':'.receive'),entityId:doc.id,after:doc.lines},q);
 }
 private async get(q:Queryable,ctx:AuthContext,id:string,kind:string,lock=false){
 const [doc]=await q.query('SELECT * FROM stock_documents WHERE business_id=$1 AND id=$2 AND kind=$3'+(lock?' FOR UPDATE':''),[ctx.businessId,isUuid(id)?id:null,kind]);
 if(!doc)throw new NotFoundException('Document not found');
 return doc;
 }
 private async list(ctx:AuthContext,kind:string,from?:string,to?:string){
 return (await this.db.query('SELECT * FROM stock_documents WHERE business_id=$1 AND kind=$2 AND ($3::date IS NULL OR created_at>=$3::date) AND ($4::date IS NULL OR created_at<$4::date+1) ORDER BY created_at DESC',[ctx.businessId,kind,from??null,to??null])).map(r=>toApi(r));
 }
 @Get('StockTransfer')
 @RequirePermission('canAccessBackOffice','canSendStock','canReceiveStock')
 transfers(@Ctx() ctx:AuthContext){return this.list(ctx,'transfer')}
 @Get('StockTransfer/:id')
 @RequirePermission('canAccessBackOffice','canSendStock','canReceiveStock')
 async transfer(@Ctx() ctx:AuthContext,@Param('id') id:string){return toApi(await this.get(this.db,ctx,id,'transfer'))}

 @Post('StockTransfer/Send')
 @RequirePermission('canSendStock')
 send(@Ctx() ctx:AuthContext,@Body() body:Row){
 return this.db.tx(async q=>{
 const {sourceId,locationId}=body;
 await this.location(q,ctx.businessId,sourceId);
 await this.location(q,ctx.businessId,locationId);
 if(sourceId===locationId|| (ctx.locationId&&ctx.locationId!==sourceId))throw new BadRequestException('Send from this location to another location');
 const items=await this.lines(q,ctx.businessId,body.lines);
 const [doc]=await q.query("INSERT INTO stock_documents(business_id,kind,status,source_id,location_id,lines,note) VALUES($1,'transfer','sent',$2,$3,$4::text::jsonb,$5) RETURNING *",[ctx.businessId,sourceId,locationId,JSON.stringify(items),body.note??null]);
 await this.move(q,ctx,doc,true);
 return toApi(doc);
 });
 }
 private receive(ctx:AuthContext,id:string,kind:string){
 return this.db.tx(async q=>{
 const doc=await this.get(q,ctx,id,kind,true);
 if(doc.status!=='sent'|| (ctx.locationId&&ctx.locationId!==doc.location_id))throw new ConflictException('Only outstanding deliveries to this location can be received');
 await this.move(q,ctx,doc);
 const [updated]=await q.query("UPDATE stock_documents SET status='received',received_at=now(),grn=CASE WHEN kind='purchase_order' THEN 'GRN-'||id::text END WHERE id=$1 RETURNING *",[doc.id]);
 return toApi(updated);
 });
 }
 @Put('StockTransfer/Receive')
 @RequirePermission('canReceiveStock')
 receiveTransfer(@Ctx() ctx:AuthContext,@Body() body:Row){return this.receive(ctx,body.id,'transfer')}

 @Get('PurchaseOrder/GetByDate')
 @RequirePermission('canAccessBackOffice')
 orders(@Ctx() ctx:AuthContext,@Query('from') from?:string,@Query('to') to?:string){return this.list(ctx,'purchase_order',from,to)}
 @Get('PurchaseOrder/:id')
 @RequirePermission('canAccessBackOffice')
 async order(@Ctx() ctx:AuthContext,@Param('id') id:string){return toApi(await this.get(this.db,ctx,id,'purchase_order'))}
 @Post('PurchaseOrder')
 @RequirePermission('canAccessBackOffice')
 draft(@Ctx() ctx:AuthContext,@Body() body:Row){return this.saveOrder(ctx,body)}
 @Put('PurchaseOrder/:id')
 @RequirePermission('canAccessBackOffice')
 amend(@Ctx() ctx:AuthContext,@Param('id') id:string,@Body() body:Row){return this.saveOrder(ctx,body,id)}
 private saveOrder(ctx:AuthContext,body:Row,id?:string){
 return this.db.tx(async q=>{
 const prev=id?await this.get(q,ctx,id,'purchase_order',true):null;
 if(prev?.status==='received')throw new ConflictException('Received orders are locked');
 await this.location(q,ctx.businessId,body.locationId);
 if(!isUuid(body.supplierId)||!/^\d{4}-\d{2}-\d{2}$/.test(body.expectedDate)||!Number.isFinite(Date.parse(body.expectedDate))||new Date(body.expectedDate).toISOString().slice(0,10)!==body.expectedDate)throw new BadRequestException('Choose a supplier and expected date');
 const lines=await this.lines(q,ctx.businessId,body.lines,body.supplierId);
 const args=[ctx.businessId,body.supplierId,body.locationId,body.expectedDate,JSON.stringify(lines),body.note??null];
 const [doc]=id?await q.query("UPDATE stock_documents SET supplier_id=$2,location_id=$3,expected_date=$4,lines=$5::text::jsonb,note=$6 WHERE business_id=$1 AND id=$7 RETURNING *",[...args,id]):await q.query("INSERT INTO stock_documents(business_id,kind,status,supplier_id,location_id,expected_date,lines,note) VALUES($1,'purchase_order','draft',$2,$3,$4,$5::text::jsonb,$6) RETURNING *",args);
 await this.audit.log(ctx,{entity:'purchase_order',action:'purchase_order.save',entityId:doc.id,after:doc},q);
 return toApi(doc);
 });
 }
 @Put('PurchaseOrder/:id/Generate')
 @RequirePermission('canAccessBackOffice')
 async generate(@Ctx() ctx:AuthContext,@Param('id') id:string){
 const [doc]=await this.db.query("UPDATE stock_documents SET status='sent' WHERE business_id=$1 AND id=$2 AND kind='purchase_order' AND status='draft' RETURNING *",[ctx.businessId,isUuid(id)?id:null]);
 if(!doc)throw new ConflictException('Only drafts can be generated');
 return toApi(doc);
 }
 @Put('PurchaseOrder/:id/Receive')
 @RequirePermission('canReceiveStock')
 receiveOrder(@Ctx() ctx:AuthContext,@Param('id') id:string){return this.receive(ctx,id,'purchase_order')}

 @Get('StockReports')
 @RequirePermission('canAccessBackOffice')
 async report(@Ctx() ctx:AuthContext,@Query('locationId') id:string,@Query('mode') mode:string){
 await this.location(this.db,ctx.businessId,id);
 const rows=mode==='non-selling'?await this.db.query(`SELECT p.name,coalesce(ps.current_stock,0) AS quantity FROM products p LEFT JOIN product_stock ps ON p.id=ps.product_id AND ps.location_id=$2
 WHERE p.business_id=$1 AND NOT p.is_archived AND p.track_stock AND NOT EXISTS(SELECT 1 FROM stock_events e WHERE e.location_id=$2 AND e.product_id=p.id AND e.reason='sale' AND e.created_at>=now()-interval '30 days') ORDER BY p.name`,[ctx.businessId,id]):
 await this.db.query(`SELECT e.created_at,p.name,e.reason,e.qty_change,e.stock_after,e.note FROM stock_events e JOIN products p ON p.id=e.product_id WHERE e.business_id=$1 AND e.location_id=$2 AND ($3::text<>'discrepancies' OR (e.reason='stock_take' AND e.qty_change<>0)) ORDER BY e.created_at DESC LIMIT 1000`,[ctx.businessId,id,mode??'history']);
 return rows.map(r=>toApi(r));
 }
}
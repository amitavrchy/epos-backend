import {BadRequestException,Body,ConflictException,Controller,Delete,ForbiddenException,Get,Module,Param,Post,Put,Res,SetMetadata} from '@nestjs/common'
import {DatabaseService,type Row} from '../database/database.service.js'
import {Ctx,AllowTokens,type AuthContext} from '../auth/auth-context.js'
import {isUuid,toApi} from '../common/entity.js'
import {AuditService} from '../audit/audit.service.js'
import {toCsv} from '../reports/reports.module.js'

const restoreTables=['categories','products','tax_rates','tax_groups','refund_reasons','discount_reasons','cash_reasons']
const targets:Record<string,string>={promotion:'promotions',band:'price_bands',modifier:'multiple_choice_groups'}
function owner(ctx:AuthContext){
 if(!ctx.isOwner)throw new ForbiddenException('Owner access required')
}
@Controller('v1/Enterprise')
@AllowTokens('user')
export class Enterprise {
 constructor(private db:DatabaseService,private audit:AuditService){}
 private timer?:ReturnType<typeof setInterval>
 onApplicationBootstrap(){
 this.timer=setInterval(()=>void this.process().catch(()=>console.error('Export worker unavailable')),5000)
 this.timer.unref()
 }
 onModuleDestroy(){clearInterval(this.timer)}
 async process(business?:string){
 await this.db.tx(async q=>{
 const [job]=await q.query("SELECT * FROM export_jobs WHERE status='queued' AND ($1::uuid IS NULL OR business_id=$1) ORDER BY created_at LIMIT 1 FOR UPDATE SKIP LOCKED",[business??null])
 if(!job)return
 const rows=await q.query("SELECT id,txn_number,barcode,location_id,device_id,staff_id,completed_at,total,tax_total,discount_total,tip FROM transactions WHERE business_id=$1 AND completed_at>=$2 AND completed_at<$3 AND status='completed' ORDER BY completed_at,id",[job.business_id,job.date_from,job.date_to])
 await q.query("UPDATE export_jobs SET status='ready',data=$1 WHERE id=$2",[toCsv(rows),job.id])
 })
 }
 @Get('summary')
 @SetMetadata('siteSummary',true)
 async summary(@Ctx() ctx:AuthContext){
 const rows=await this.db.query(`SELECT l.name,l.id,b.currency,count(t.id)::int AS sales,coalesce(sum(t.total),0) AS gross,coalesce(sum(t.tax_total),0) AS tax,
 coalesce(sum(t.total) FILTER (WHERE t.completed_at>=now()-interval '7 days'),0) AS recent,
 coalesce(sum(t.total) FILTER (WHERE t.completed_at<now()-interval '7 days' AND t.completed_at>=now()-interval '14 days'),0) AS prior
 FROM locations l JOIN businesses b ON b.id=l.business_id LEFT JOIN transactions t ON t.location_id=l.id AND t.status='completed' AND t.completed_at>=now()-interval '30 days'
 WHERE l.business_id=$1 AND ($2::uuid IS NULL OR l.id=$2) GROUP BY l.id,b.currency ORDER BY l.name`,[ctx.businessId,ctx.siteId??null])
 return rows.map(r=>toApi(r))
 }
 @Get('account')
 async account(@Ctx() ctx:AuthContext){
 owner(ctx)
 const [details]=await this.db.query('SELECT b.plan,b.currency,p.charge_period,p.amount,p.next_collection,p.payment_method_label FROM businesses b LEFT JOIN billing_profiles p ON p.business_id=b.id WHERE b.id=$1',[ctx.businessId])
 const offers=await this.db.query('SELECT id,amount,details,expires_at FROM capital_offers WHERE business_id=$1 AND expires_at>now()',[ctx.businessId])
 return {details:toApi(details),offers:offers.map(o=>toApi(o))}
 }
 @Get('deleted')
 async deleted(@Ctx() ctx:AuthContext){
 owner(ctx)
 return this.db.query(restoreTables.map(t=>"SELECT id,name,'"+t+"' AS kind FROM "+t+" WHERE business_id=$1 AND "+(t==='products'?'is_archived':'is_deleted')).join(' UNION ALL ')+' ORDER BY kind,name',[ctx.businessId])
 }
 @Put('restore/:kind/:id')
 async restore(@Ctx() ctx:AuthContext,@Param('kind') kind:string,@Param('id') id:string){
 owner(ctx)
 if(!restoreTables.includes(kind)||!isUuid(id))throw new BadRequestException()
 const key=kind==='products'?'is_archived':'is_deleted'
 return this.db.tx(async q=>{
 const [r]=await q.query('UPDATE '+kind+' SET '+key+'=false WHERE business_id=$1 AND id=$2 AND '+key+' RETURNING id',[ctx.businessId,id])
 if(!r)throw new ConflictException('Record no longer available')
 await this.audit.log(ctx,{entity:kind,action:'data.restore',entityId:id},q)
 return r
 })
 }
 @Post('downloads')
 async start(@Ctx() ctx:AuthContext,@Body() b:Row){
 owner(ctx)
 const from=Date.parse(b.from),to=Date.parse(b.to)
 const cutoff=new Date();cutoff.setUTCFullYear(cutoff.getUTCFullYear()-2);cutoff.setUTCHours(0,0,0,0)
 if(!(from>=+cutoff&&from<to&&to<=Date.now()+1000))throw new BadRequestException('Choose a period within the last two years')
 const [row]=await this.db.query('INSERT INTO export_jobs(business_id,requested_by,date_from,date_to) VALUES($1,$2,$3,$4) RETURNING id',[ctx.businessId,ctx.userId,new Date(from),new Date(to)])
 return row
 }
 @Get('downloads')
 async jobs(@Ctx() ctx:AuthContext){
 owner(ctx)
 return (await this.db.query('SELECT id,date_from,date_to,status,created_at FROM export_jobs WHERE business_id=$1 AND requested_by=$2 ORDER BY created_at DESC LIMIT 50',[ctx.businessId,ctx.userId])).map(r=>toApi(r))
 }
 @Get('downloads/:id')
 async download(@Ctx() ctx:AuthContext,@Param('id') id:string,@Res({passthrough:true}) res:{setHeader:(k:string,v:string)=>void}){
 owner(ctx)
 const [row]=await this.db.query("SELECT data FROM export_jobs WHERE business_id=$1 AND requested_by=$2 AND id=$3 AND status='ready'",[ctx.businessId,ctx.userId,isUuid(id)?id:null])
 if(!row)throw new ConflictException('Download unavailable')
 res.setHeader('Content-Type','text/csv; charset=utf-8')
 return row.data
 }
 @Get('sites')
 async sites(@Ctx() ctx:AuthContext){
 owner(ctx)
 const result:Row={}
 for(const [key,table] of Object.entries({areas:'location_areas',groups:'product_groups',rules:'site_rules',...targets})){
 const fields=Object.hasOwn(targets,key)?'id,name':'*'
 result[key]=(await this.db.query('SELECT '+fields+' FROM '+table+' WHERE business_id=$1',[ctx.businessId])).map(r=>toApi(r))
 }
 result.locations=(await this.db.query('SELECT id,name,area_id,receipt_footer FROM locations WHERE business_id=$1',[ctx.businessId])).map(r=>toApi(r))
 return result
 }
 @Post('sites')
 async assign(@Ctx() ctx:AuthContext,@Body() b:Row){
 owner(ctx)
 const bid=ctx.businessId
 return this.db.tx(async q=>{
 const check=async (table:string,id:string)=>{
 if(!isUuid(id)||!(await q.query('SELECT id FROM '+table+' WHERE id=$1 AND business_id=$2',[id,bid])).length)throw new BadRequestException('Check the selected '+table)
 }
 if(b.areaId)await check('location_areas',b.areaId)
 if(['area','group'].includes(b.kind)&&(!b.name?.trim()||b.name.length>120))throw new BadRequestException('Enter a name')
 let result
 if(b.kind==='area')result=await q.query('INSERT INTO location_areas(business_id,name,parent_id) VALUES($1,$2,$3) RETURNING id',[bid,b.name,b.areaId||null])
 else if(b.kind==='group'){
 if(!Array.isArray(b.ids)||!b.ids.length||!b.ids.every(isUuid)||(await q.query('SELECT id FROM products WHERE business_id=$1 AND id=ANY($2)',[bid,b.ids])).length!==b.ids.length)throw new BadRequestException('Choose products')
 result=await q.query('INSERT INTO product_groups(business_id,name,product_ids) VALUES($1,$2,$3) RETURNING id',[bid,b.name,b.ids])
 }else if(b.kind==='location'){
 await check('locations',b.id)
 result=await q.query('UPDATE locations SET area_id=$1,receipt_footer=$2 WHERE id=$3 AND business_id=$4 RETURNING id',[b.areaId||null,String(b.footer??'').slice(0,500),b.id,bid])
 }else{
 if(!b.areaId||!Object.hasOwn(targets,b.kind))throw new BadRequestException('Choose an area and rule')
 await check(targets[b.kind],b.id)
 if(b.kind==='modifier')await check('product_groups',b.groupId)
 result=await q.query('INSERT INTO site_rules(business_id,area_id,kind,target_id,group_id) VALUES($1,$2,$3,$4,$5) RETURNING id',[bid,b.areaId,b.kind,b.id,b.kind==='modifier'?b.groupId:null])
 }
 await this.audit.log(ctx,{action:'site.'+b.kind,entity:'site',entityId:result[0].id},q)
 return result[0]
 })
 }
 @Delete('sites/:id')
 async remove(@Ctx() ctx:AuthContext,@Param('id') id:string){
 owner(ctx)
 await this.db.query('DELETE FROM site_rules WHERE business_id=$1 AND id=$2',[ctx.businessId,isUuid(id)?id:null])
 return {ok:true}
 }
}
@Module({controllers:[Enterprise]})
export class EnterpriseModule{}

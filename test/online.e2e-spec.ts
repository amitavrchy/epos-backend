import {ReportsService} from '../src/reports/reports.module.js'
import {createApp,setupBusiness,api} from './helpers.js';
it('scopes public sales, validates deposits and slots, checks stock and reverses cancellations once',async()=>{
 const app=await createApp()
 try{
 const b=await setupBusiness(app)
 const category=(await b.owner.post('/v1/Category',{name:'Retail'}).expect(201)).body
 const p=(await b.owner.post('/v1/Product',{name:'Pen',salePrice:125,sellOnWeb:true,categoryId:category.id}).expect(201)).body
 const base={locationId:b.locationId,title:'Shop',capacity:2,servicePrice:300,isEnabled:true}
 await b.owner.post('/v1/Storefront',{...base,deposit:301}).expect(400)
 const store=(await b.owner.post('/v1/Storefront',{...base,deposit:200}).expect(201)).body
 await b.owner.post('/v1/Storefront/'+store.id+'/Sync').expect(201)
 const url='/v1/shop/'+store.id
 const guest=api(app)
 expect((await guest.get(url).expect(200)).body.menu[0].available).toBe(false)
 await b.owner.post('/v1/Inventory/'+p.id+'/Update',{mode:'add',quantity:1}).expect(200)
 const body={slot:new Date(Math.ceil(Date.now()/1800000+2)*1800000).toISOString(),fulfilment:'collection',customer:{name:'Guest',phone:'123456'},items:[{productId:p.id,quantity:1}],total:125}
 await guest.post(url+'/orders',{...body,total:0}).expect(409)
 const placed=(await guest.post(url+'/orders',body).expect(201)).body
 await guest.post(url+'/orders',body).expect(409)
 await b.owner.put('/v1/WebOrders/'+placed.reference,{status:'cancelled'}).expect(200)
 await b.owner.put('/v1/WebOrders/'+placed.reference,{status:'cancelled'}).expect(409)
 const book=()=>guest.post(url+'/orders',{...body,fulfilment:'booking',covers:2}).expect(201)
 const first=(await book()).body, second=(await book()).body
 expect(first.status).toBe('confirmed')
 expect(second.status).toBe('waitlist')
 const area=(await b.owner.post('/v1/TablePlan/SeatingAreas',{locationId:b.locationId,name:'Main'}).expect(201)).body
 const table=(await b.owner.post('/v1/TablePlan/SeatingTables',{seatingAreaId:area.id,name:'A',seats:4}).expect(201)).body
 const assign=(id:string)=>b.owner.put('/v1/WebOrders/'+id,{tableId:table.id,status:'confirmed'})
 await assign(first.reference).expect(200)
 await assign(second.reference).expect(409)
 const company=(await b.owner.get('/v1/CompanyDetails')).body
 await app.get(ReportsService).schedule(company.id)
 expect((await b.owner.get('/v1/Outbox')).body).toHaveLength(1)
 await b.owner.put('/v1/WebOrders/'+first.reference,{status:'cancelled'}).expect(200)
 expect((await b.owner.get('/v1/Outbox')).body).toHaveLength(0)
 await assign(second.reference).expect(200)
 const appId=(await b.owner.post('/v1/AppInstall',{app:'OpenTable',locationId:b.locationId}).expect(201)).body.id
 const token=(await b.owner.post('/v1/ApiDevice',{name:'Connector'}).expect(201)).body.token
 const external=api(app,token)
 const endpoint='/v5/connectors/'+appId
 const request={...body,fulfilment:'booking',covers:2,externalId:'booking-1'}
 const created=(await external.post(endpoint+'/orders',request).expect(201)).body
 expect((await external.post(endpoint+'/orders',request).expect(201)).body.reference).toBe(created.reference)
 expect((await external.get(endpoint+'/feed').expect(200)).body).toHaveLength(3)
 await guest.get(endpoint+'/feed').expect(401)
 for(const vendor of ['Shopify','Deputy','Loyalzoo','Mailchimp','Local Reviews']){
 const id=(await b.owner.post('/v1/AppInstall',{app:vendor,locationId:b.locationId}).expect(201)).body.id
 await external.get('/v5/connectors/'+id+'/feed').expect(200)
 }
 await b.owner.put('/v1/Storefront/'+store.id,{logoUrl:'javascript:bad'}).expect(400)
 await b.owner.put('/v1/Storefront/'+store.id,{darkTheme:true,tagline:'Hello',gallery:'https://example.invalid/one'}).expect(200)
 expect((await guest.get(url)).body.tagline).toBe('Hello')
 await b.till.post('/v1/end-of-day/'+b.deviceId+'/open',{float:0}).expect(201)
 await b.owner.put('/v1/CompanyDetails',{mustOrderOnTab:true}).expect(200)
 const lines=[{productId:p.id,quantity:1}]
 await b.till.post('/v1/Transaction',{lines,action:'order'}).expect(400)
 const sale=(await b.till.post('/v1/Transaction',{lines,tableId:table.id}).expect(201)).body
 const link=(await b.till.post('/v1/transactions/'+sale.id+'/table-link').expect(201)).body
 await guest.post('/v1/link/'+link.id+'/simulate').expect(201)
 await guest.post('/v1/link/'+link.id+'/simulate').expect(409)
 expect((await b.till.get('/v1/Transaction/'+sale.id)).body.status).toBe('completed')
 }finally{await app.close()}
},60000)
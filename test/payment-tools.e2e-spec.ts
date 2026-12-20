import {createApp,setupBusiness,api} from './helpers.js'
import {ReportsService} from '../src/reports/reports.module.js'
import {randomUUID} from 'node:crypto'
it('enforces single-use links and partial captures and queues receipts locally',async()=>{
 const app=await createApp()
 try{
 const b=await setupBusiness(app)
 const link=(await b.owner.post('/v1/PaymentLink',{description:'Order',amount:300,expiresAt:new Date(Date.now()+60000)}).expect(201)).body
 const url='/v1/link/'+link.id
 expect((await api(app).get(url).expect(200)).body.amount).toBe(300)
 await api(app).post(url+'/simulate').expect(201)
 await api(app).post(url+'/simulate').expect(409)
 await api(app).get(url).expect(404)
 await b.till.post('/v1/end-of-day/'+b.deviceId+'/open',{float:0}).expect(201)
 const p=(await b.owner.post('/v1/Product',{name:'Tea',salePrice:300}).expect(201)).body
 const sale=(await b.till.post('/v1/Transaction',{lines:[{productId:p.id,quantity:1}]}).expect(201)).body
 const path='/v1/transactions/'+sale.id
 const hold={terminalId:'mock',amount:500,reference:'hold_'+randomUUID()}
 await b.till.post(path+'/hold-card',hold).expect(201)
 await b.till.post(path+'/hold-card',hold).expect(409)
 const pay={amount:100,tenderTypeId:b.tender('Integrated Card'),holdReference:hold.reference}
 await b.till.post(path+'/pay',pay).expect(200)
 await b.till.post(path+'/pay',pay).expect(409)
 await b.till.post(path+'/pay',{amount:200,tenderTypeId:b.tender('Cash')}).expect(200)
 await b.till.post('/v1/Transaction/'+sale.id+'/digital',{channel:'email',recipient:'abc@example.invalid'}).expect(201)
 expect((await b.owner.get('/v1/Outbox').expect(200)).body[0].kind).toBe('receipt')
 await b.till.post(path+'/rating',{stars:5}).expect(201)
 await b.till.post(path+'/rating',{stars:1}).expect(409)
 expect((await b.owner.get('/v1/reports/satisfaction').expect(200)).body.items[0].stars).toBe(5)
 const install=(await b.owner.post('/v1/AppInstall',{locationId:b.locationId,app:'Xero'}).expect(201)).body
 for(const mode of ['daily','transactions','purchases','products','customers','suppliers']){
 const res=await b.owner.get('/v1/reports/accounting/'+install.id+'/'+mode).expect(200)
 if(mode==='transactions')expect(res.text).toContain(sale.id)
 }
 await b.owner.post('/v1/Widget',{name:'Today',reportKey:'bookkeeping',recipient:'example@example.invalid',frequency:'daily'}).expect(201)
 const reports=app.get(ReportsService)
 const businessId=(await b.owner.get('/v1/CompanyDetails').expect(200)).body.id
 expect(businessId).toBeTruthy()
 await reports.schedule(businessId)
 await reports.schedule(businessId)
 expect((await b.owner.get('/v1/Outbox')).body.filter((m:{kind:string})=>m.kind==='report')).toHaveLength(1)
 }finally{await app.close()}
},60000)

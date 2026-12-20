import {CashService} from '../src/cash/cash.module.js'
import {DatabaseService} from '../src/database/database.service.js'
import {createApp,setupBusiness,api} from './helpers.js';
it('checks pay multipliers, clocking state, tip settlement, shift totals and device sync',async()=>{
 const app=await createApp()
 try{
 const b=await setupBusiness(app)
 await b.till.post('/v1/end-of-day/'+b.deviceId+'/open',{float:0}).expect(201)
 await b.till.put('/v1/sync/settings',{scaleId:'scale-1',darkDisplay:true}).expect(200)
 await b.till.put('/v1/sync/settings',{scaleId:'bad/path'}).expect(400)
 expect((await b.device.get('/v1/sync/pull').expect(200)).body.device.tillSettings.darkDisplay).toBe(true)
 const type=(await b.owner.post('/v1/ClockingType',{name:'Overtime',multiplier:2}).expect(201)).body
 await b.till.post('/v1/Clocking',{action:'out'}).expect(409)
 await b.till.post('/v1/Clocking',{action:'in',startedAt:'2025-01-01'}).expect(400)
 await b.till.post('/v1/Clocking',{action:'in',typeId:type.id}).expect(201)
 await b.till.post('/v1/Clocking',{action:'in'}).expect(409)
 await b.till.post('/v1/Clocking',{action:'out'}).expect(201)
 expect(Number((await b.owner.get('/v1/Clocking').expect(200)).body[0].multiplier)).toBe(2)
 await b.owner.put('/v1/CompanyDetails',{tippingEnabled:true}).expect(200)
 await b.owner.put('/v1/TenderType/'+b.tender('Cash'),{serverBanked:true}).expect(200)
 const p=(await b.owner.post('/v1/Product',{name:'Tea',salePrice:300}).expect(201)).body
 const t=(await b.till.post('/v1/Transaction',{lines:[{productId:p.id,quantity:1}]}).expect(201)).body
 const pay=()=>b.till.post('/v1/transactions/'+t.id+'/pay',{amount:350,tip:50,tenderTypeId:b.tender('Cash')})
 await pay().expect(409)
 await b.till.post('/v1/BankingShift',{action:'open'}).expect(201)
 expect((await pay().expect(200)).body.total).toBe(350)
 const review=(await b.till.post('/v1/BankingShift',{action:'close'}).expect(201)).body
 expect(review.items[0]).toMatchObject({amount:300,tips:50})
 expect((await b.owner.get('/v1/reports/gratuities').expect(200)).body.items[0].amount).toBe(50)
 const [role]=(await b.owner.get('/v1/Role').expect(200)).body.filter((x:{permissions:{canAccessBackOffice:boolean}})=>x.permissions.canAccessBackOffice)
 const credentials={email:'sub'+Date.now()+'@example.com',password:'testonly123'}
 const sub=(await b.owner.post('/v1/SubLogin',{...credentials,roleId:role.id}).expect(201)).body
 await api(app).post('/v1/auth/login',credentials).expect(200)
 await b.owner.put('/v1/SubLogin/'+sub.id,{isActive:false}).expect(200)
 await api(app).post('/v1/auth/login',credentials).expect(401)
 const cash=app.get(CashService);
 const db=app.get(DatabaseService);
 await db.query("UPDATE end_of_days SET start_time=now()-interval '3 days' WHERE device_id=$1",[b.deviceId]);
 const current='/v1/end-of-day/'+b.deviceId+'/current';
 expect((await b.till.get(current)).body.reminder).toBe(true);
 await cash.autoClose();
 expect((await b.till.get(current)).body.needsFloat).toBe(false);
 await b.owner.put('/v1/Device/'+b.deviceId,{autoClose:true}).expect(200);
 await cash.autoClose();
 expect((await b.till.get(current)).body.lastClosed.report.automatic).toBe(true);
 }finally{await app.close()}
},60000)
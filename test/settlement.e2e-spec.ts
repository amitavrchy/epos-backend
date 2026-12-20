import {createApp,setupBusiness} from './helpers.js'
it('limits SNAP and EBT cash, charges a disclosed fee and records cash rounding',async()=>{
 const app=await createApp()
 try{
 const b=await setupBusiness(app,'USD')
 await b.till.post('/v1/end-of-day/'+b.deviceId+'/open',{float:0}).expect(201)
 const lines=[]
 for(const benefit of ['snap','cash',null]){
 const p=(await b.owner.post('/v1/Product',{name:'Product '+benefit,salePrice:101,benefit}).expect(201)).body
 lines.push({productId:p.id,quantity:1})
 }
 const create=async()=> (await b.till.post('/v1/Transaction',{lines}).expect(201)).body
 const sale=await create()
 const pay=(saleId:string,tenderTypeId:string,amount:number,surcharge?:number)=>b.till.post('/v1/transactions/'+saleId+'/pay',{amount,tenderTypeId,surcharge})
 const snap=(await b.owner.post('/v1/TenderType',{name:'SNAP',classification:'card',isIntegrated:true,benefit:'snap'}).expect(201)).body
 await pay(sale.id,snap.id,101).expect(400)
 await b.owner.put('/v1/CompanyDetails',{ebtAuthorized:true}).expect(200)
 await pay(sale.id,snap.id,102).expect(400)
 await pay(sale.id,snap.id,101).expect(200)
 await pay(sale.id,snap.id,1).expect(400)
 const cash=(await b.owner.post('/v1/TenderType',{name:'Benefit cash',classification:'card',isIntegrated:true,benefit:'cash'}).expect(201)).body
 await pay(sale.id,cash.id,101).expect(200)
 await b.owner.put('/v1/TenderType/'+b.tender('Cash'),{roundingStep:5}).expect(200)
 const paid=(await pay(sale.id,b.tender('Cash'),100).expect(200)).body
 expect(paid).toMatchObject({completed:true,total:302,cashAdjustment:-1})
 const other=await create()
 await b.owner.put('/v1/TenderType/'+b.tender('Card'),{surchargePercent:4}).expect(400)
 await b.owner.put('/v1/TenderType/'+b.tender('Card'),{surchargePercent:3}).expect(200)
 await pay(other.id,b.tender('Card'),303).expect(409)
 expect((await pay(other.id,b.tender('Card'),303,9).expect(200)).body).toMatchObject({surcharge:9,completed:true,total:312})
 }finally{await app.close()}
},60000)

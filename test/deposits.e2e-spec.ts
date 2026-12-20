import {createApp,setupBusiness} from './helpers.js'
it('excludes deposits from offers and cash discounts and reconciles accounting reports',async()=>{
 const app=await createApp()
 try{
 const b=await setupBusiness(app,'USD')
 await b.till.post('/v1/end-of-day/'+b.deviceId+'/open',{float:0}).expect(201)
 await b.owner.put('/v1/CompanyDetails',{cashDiscountEnabled:true,cashDiscountPercent:10}).expect(200)
 const p=(await b.owner.post('/v1/Product',{name:'Juice',salePrice:200,containerFee:20}).expect(201)).body
 await b.owner.post('/v1/Promotion',{name:'Half price',promotionType:'percentage',percentage:50}).expect(201)
 const sale=(await b.till.post('/v1/Transaction',{lines:[{productId:p.id,quantity:2}]}).expect(201)).body
 expect(sale.total).toBe(240)
 const pay=(await b.till.post('/v1/transactions/'+sale.id+'/pay',{amount:220,tenderTypeId:b.tender('Cash')}).expect(200)).body
 expect(pay.completed).toBe(true)
 expect(pay.cashDiscount).toBe(20)
 for(const k of ['bookkeeping','tax-day','tax-month','tax-quarter','tax-year','customers','credit','signups','promotions','device-groups','container-fees','discounts']){
 const r=(await b.owner.get('/v1/reports/'+k).expect(200)).body
 if(k==='bookkeeping')expect(r.items[0]).toMatchObject({gross:220,deposits:40})
 if(k==='container-fees')expect(r.items[0].amount).toBe(40)
 if(k==='promotions')expect(r.items[0].amount).toBe(200)
 }
 }finally{await app.close()}
},60000)
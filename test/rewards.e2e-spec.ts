import {api,createApp,setupBusiness} from './helpers.js'
import {randomUUID} from 'node:crypto'
it('issues and spends a gift once, tracks minutes and limits feedback to once per receipt',async()=>{
 const app=await createApp()
 try{
 const b=await setupBusiness(app)
 await b.till.post('/v1/end-of-day/'+b.deviceId+'/open',{float:0}).expect(201)
 await b.owner.put('/v1/CompanyDetails',{loyaltyEnabled:true,receiptSettings:{feedbackQr:true,reviewUrl:'https://example.invalid/review'}}).expect(200)
 const c=(await b.owner.post('/v1/Customer',{forename:'Ana'}).expect(201)).body
 const gift=(await b.owner.post('/v1/Product',{name:'Gift card',salePrice:250,giftCard:true}).expect(201)).body
 const product=(await b.owner.post('/v1/Product',{name:'Minutes',salePrice:250,bundleMinutes:20}).expect(201)).body
 const create=async(productId:string)=>(await b.till.post('/v1/Transaction',{customerId:c.id,lines:[{productId,quantity:1}]}).expect(201)).body
 const card=(await b.owner.post('/v1/TenderType',{name:'Gift',classification:'other',accountKind:'gift'}).expect(201)).body
 const pay=(id:string,tenderTypeId:string,noteCode?:string)=>b.till.post('/v1/transactions/'+id+'/pay',{amount:250,tenderTypeId,noteCode})
 const sale=await create(gift.id)
 const issue=(await pay(sale.id,b.tender('Cash')).expect(200)).body
 const code=issue.gifts[0].barcode
 const redeemed=(await pay((await create(product.id)).id,card.id,code).expect(200)).body
 expect(redeemed).toMatchObject({minutes:20,stamps:1})
 await pay((await create(product.id)).id,card.id,code).expect(409)
 const use=(amount:number)=>b.till.post('/v1/Customer/'+c.id+'/minutes',{amount,reference:randomUUID()})
 await use(15).expect(201)
 await use(6).expect(409)
 const receipt=(await b.till.get('/v1/Transaction/'+sale.id+'/receipt').expect(200)).body
 expect(receipt.qr).toContain(issue.reviewToken)
 const submit=()=>api(app).post('/v1/feedback/'+issue.reviewToken,{stars:4,review:'Nice'})
 expect((await submit().expect(201)).body.url).toBe('https://example.invalid/review')
 await submit().expect(409)
 }finally{await app.close()}
},60000)

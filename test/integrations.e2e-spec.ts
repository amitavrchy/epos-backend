import {createApp,setupBusiness,api} from './helpers.js'
import {URI,TOTP} from 'otpauth'
it('checks API token scope and revocation, transactional imports, webhook queue and authenticator sign-in',async()=>{
 const app=await createApp()
 try{
 const b=await setupBusiness(app)
 const sheet={sheet:'products',locationId:b.locationId,csv:'name,salePrice,sku\n"Test, Item",125,abc'}
 await b.owner.post('/v1/BulkImport',sheet).expect(403)
 await b.owner.post('/v1/AppInstall',{locationId:b.locationId,app:'Bulk Import'}).expect(201)
 await b.owner.post('/v1/BulkImport',{...sheet,csv:sheet.csv+'\nInvalid,-100,sku'}).expect(400)
 await b.owner.post('/v1/BulkImport',sheet).expect(201)
 await b.owner.post('/v1/Webhook',{entity:'product',name:'Events',url:'https://example.invalid/new'}).expect(201)
 await b.owner.post('/v1/Product',{name:'Test',salePrice:100}).expect(201)
 expect((await b.owner.get('/v1/WebhookQueue').expect(200)).body).toHaveLength(1)
 const device=(await b.owner.post('/v1/ApiDevice',{name:'Accounting'}).expect(201)).body
 const external=api(app,device.token)
 expect((await external.get('/v4/Product').expect(200)).body).toHaveLength(2)
 await external.get('/v5/stock').expect(200)
 await external.get('/v1/Customer').expect(401)
 await b.owner.put('/v1/ApiDevice/'+device.id+'/revoke').expect(200)
 await external.get('/v5/Product').expect(401)
 const password='secret123'
 const enrollment=await b.owner.post('/v1/auth/authenticator',{password}).expect(201)
 const otp=URI.parse(enrollment.body.uri) as TOTP
 const code=otp.generate()
 await b.owner.post('/v1/auth/authenticator',{password,code}).expect(201)
 const guest=api(app)
 await guest.post('/v1/auth/login',{email:b.email,password}).expect(401)
 await guest.post('/v1/auth/login',{email:b.email,password,code}).expect(200)
 await guest.post('/v1/auth/login',{email:b.email,password,code}).expect(401)
 }finally{await app.close()}
},60000)
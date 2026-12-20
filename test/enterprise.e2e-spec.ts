import {api,createApp,setupBusiness} from './helpers.js'
import {Enterprise} from '../src/setup/enterprise.module.js'
it('scopes site reports and area rules, restores archived data and prepares historical downloads',async()=>{
 const app=await createApp()
 try{
 const b=await setupBusiness(app)
 const base='/v1/Enterprise/'
 const p=(await b.owner.post('/v1/Product',{name:'New',salePrice:300}).expect(201)).body
 await b.owner.del('/v1/Product/'+p.id).expect(200)
 expect((await b.owner.get(base+'deleted').expect(200)).body[0].id).toBe(p.id)
 await b.owner.put(base+'restore/products/'+p.id).expect(200)
 const area=(await b.owner.post(base+'sites',{kind:'area',name:'Region'}).expect(201)).body
 const sub=(await b.owner.post(base+'sites',{kind:'area',name:'City',areaId:area.id}).expect(201)).body
 await b.owner.post(base+'sites',{kind:'group',name:'Menu',ids:[p.id]}).expect(201)
 const promo=(await b.owner.post('/v1/Promotion',{name:'Local',promotionType:'percentage',percentage:30}).expect(201)).body
 await b.owner.post(base+'sites',{kind:'promotion',areaId:area.id,id:promo.id}).expect(201)
 const sync=async()=>(await b.device.get('/v1/sync/pull').expect(200)).body
 expect((await sync()).promotions).toHaveLength(0)
 await b.owner.post(base+'sites',{kind:'location',id:b.locationId,areaId:sub.id,footer:'Thanks'}).expect(201)
 expect((await sync()).promotions).toHaveLength(1)
 expect((await sync()).company.receiptSettings.footerMessage).toBe('Thanks')
 const credentials={email:'site-'+b.email,password:'secret123'}
 const role=(await b.owner.get('/v1/Role')).body.find((r:{permissions:{canAccessBackOffice:boolean}})=>r.permissions.canAccessBackOffice)
 await b.owner.post('/v1/SubLogin',{...credentials,roleId:role.id,siteId:b.locationId}).expect(201)
 const user=api(app,(await api(app).post('/v1/auth/login',credentials).expect(200)).body.accessToken)
 await user.get('/v1/Customer').expect(403)
 expect((await user.get(base+'summary').expect(200)).body[0].id).toBe(b.locationId)
 await b.owner.get(base+'account').expect(200)
 const to=new Date().toISOString()
 await b.owner.post(base+'downloads',{from:'2000-01-01',to}).expect(400)
 const job=(await b.owner.post(base+'downloads',{from:new Date(Date.now()-100000).toISOString(),to}).expect(201)).body
 const company=(await b.owner.get('/v1/CompanyDetails')).body
 await app.get(Enterprise).process(company.id)
 await b.owner.get(base+'downloads/'+job.id).expect(200)
 }finally{await app.close()}
},60000)

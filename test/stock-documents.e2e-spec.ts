import {createApp,setupBusiness} from './helpers.js';
it('locks received orders, records costs, sends once and receives once across two locations',async()=>{
 const app=await createApp();
 try{
 const b=await setupBusiness(app);
 const other=(await b.owner.post('/v1/Location',{name:'Annex'}).expect(201)).body;
 const supplier=(await b.owner.post('/v1/Supplier',{name:'Supplier'}).expect(201)).body;
 const p=(await b.owner.post('/v1/Product',{name:'Paper',supplierId:supplier.id,salePrice:100}).expect(201)).body;
 const lines=[{productId:p.id,quantity:4,costPrice:50,isCostPriceIncTax:true}];
 const order={lines,locationId:b.locationId,supplierId:supplier.id,expectedDate:'2027-01-01'};
 const doc=(await b.owner.post('/v1/PurchaseOrder',order).expect(201)).body;
 const path='/v1/PurchaseOrder/'+doc.id;
 await b.owner.put(path+'/Receive').expect(409);
 await b.owner.put(path+'/Generate').expect(200);
 expect((await b.owner.put(path+'/Receive').expect(200)).body.grn).toMatch(/^GRN-/);
 await b.owner.put(path,order).expect(409);
 expect((await b.owner.get('/v1/Product/'+p.id).expect(200)).body.costPrice).toBe(50);
 const transfer={sourceId:b.locationId,locationId:other.id,lines};
 await b.owner.post('/v1/StockTransfer/Send',{...transfer,lines:[{productId:p.id,quantity:1.5}]}).expect(400);
 const sent=(await b.owner.post('/v1/StockTransfer/Send',transfer).expect(201)).body;
 await b.till.put('/v1/StockTransfer/Receive',{id:sent.id}).expect(409);
 await b.owner.put('/v1/StockTransfer/Receive',{id:sent.id}).expect(200);
 await b.owner.put('/v1/StockTransfer/Receive',{id:sent.id}).expect(409);
 const [item]=(await b.owner.get('/v1/StockReports?mode=non-selling&locationId='+other.id).expect(200)).body;
 expect(Number(item.quantity)).toBe(4);
 const history=(await b.owner.get('/v1/StockReports?mode=history&locationId='+b.locationId).expect(200)).body;
 expect(history).toHaveLength(2);
 expect(Number(history[0].stockAfter)).toBe(0);
 }finally{await app.close()}
},60000);
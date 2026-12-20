import type {Queryable,Row} from '../database/database.service.js'

export async function siteRules(db:Queryable,business:string,location?:string){
 if(!location)return []
 return db.query(`WITH RECURSIVE areas(id) AS (
 SELECT area_id FROM locations WHERE id=$2 AND business_id=$1
 UNION SELECT a.parent_id FROM location_areas a JOIN areas ON a.id=areas.id WHERE a.business_id=$1)
 SELECT r.*,g.product_ids,EXISTS(SELECT 1 FROM areas WHERE areas.id=r.area_id) AS applies
 FROM site_rules r LEFT JOIN product_groups g ON g.id=r.group_id WHERE r.business_id=$1`,[business,location])
}

export function scopedRules(rows:Row[],rules:Row[],kind:string){
 return rows.filter(row=>{
 const bindings=rules.filter(r=>r.kind===kind&&r.target_id===row.id)
 return !bindings.length||bindings.some(r=>r.applies)
 })
}

export function areaModifiers(links:Row[],rules:Row[],products:string[]){
 const ids=new Set(products)
 for(const rule of rules){
 if(rule.kind!=='modifier'||!rule.applies)continue
 for(const product of rule.product_ids){
 if(ids.has(product)&&!links.some(l=>l.product_id===product&&l.group_id===rule.target_id))links.push({product_id:product,group_id:rule.target_id})
 }
 }
}

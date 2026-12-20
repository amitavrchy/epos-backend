import {AccountController} from './accounts.js';
import { CallerIdController, InvoicesController } from './invoices.js';
import { Module,ForbiddenException } from '@nestjs/common';
import { crudController } from '../common/crud.controller.js';
import { CustomerDef, CustomerTypeDef, LocationDef } from '../common/entities.js';

/** Customer records (F096). There is deliberately no merge endpoint (BL052). */
const CustomerCrud = crudController({
  path: 'v1/Customer',
  def: CustomerDef,
  refs: { customerTypeId: CustomerTypeDef, signUpLocationId: LocationDef },
  filters: ['customerTypeId', 'cardNumber'],
  readTokens: ['user', 'staff'],
  readPermission: ['canAccessCustomers', 'canAccessBackOffice'],
  writePermission: ['canAccessCustomers', 'canAccessBackOffice'],
  async beforeSave(h, ctx, body, existing) {
    const cap=ctx.permissions.maxCustomerCreditLimit;
    if(!ctx.isOwner && cap!=null && Number(body.maxCredit)>cap)throw new ForbiddenException('Max credit exceeds role limit');
    if (!existing && body.customerTypeId && body.maxCredit === undefined) {
      const [t] = await h.q.query('SELECT default_max_credit FROM customer_types WHERE id = $1 AND business_id = $2', [body.customerTypeId, ctx.businessId]);
      if (t) return { max_credit: ctx.isOwner || cap==null?t.default_max_credit:Math.min(cap,t.default_max_credit) };
    }
    if (!existing && !body.signUpLocationId && ctx.locationId) return { sign_up_location_id: ctx.locationId };
  },
});

const CustomerTypeCrud = crudController({ path: 'v1/CustomerType', def: CustomerTypeDef });

@Module({ controllers: [AccountController, InvoicesController, CallerIdController, CustomerCrud, CustomerTypeCrud] })
export class CustomersModule {}

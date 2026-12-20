import type { EntityDef } from './entity.js';

/** Entity definitions (API field names are camelCase; columns snake_case). Money = integer minor units. */

export const LocationDef: EntityDef = {
  table: 'locations',
  name: 'location',
  search: ['name', 'town', 'post_code'],
  fields: {
    name: { type: 'string', required: true, max: 120 },
    description: { type: 'string', max: 500 },
    address1: { type: 'string', max: 200 },
    address2: { type: 'string', max: 200 },
    town: { type: 'string', max: 100 },
    county: { type: 'string', max: 100 },
    postCode: { type: 'string', max: 20 },
    phone: { type: 'string', max: 40 },
    emailAddress: { type: 'string', max: 200 },
    timeZone: { type: 'string', max: 60 },
    language: { type: 'string', max: 10 },
    showTabs: { type: 'bool' },
    numberOfTabs: { type: 'int', min: 0, max: 999 },
    tabSpendLimit: { type: 'money', min: 0 },
    isWarehouse: { type: 'bool' },
    isDefault: { type: 'bool' },
    isActive: { type: 'bool' },
  },
};

export const DeviceDef: EntityDef = {
  table: 'devices',
  name: 'device',
  search: ['name'],
  fields: {
    name: { type: 'string', required: true, max: 120 },
    description: { type: 'string', max: 500 },
    locationId: { type: 'uuid', required: true },
    autoClose:{type:'bool'},
    deviceGroup: { type:'string', max:80 },
    deviceType: { type: 'enum', values: ['till', 'handheld', 'kitchen_display', 'kiosk'] },
    priceMode: { type: 'enum', values: ['eat_in', 'eat_out'] },
    defaultDiningOption: { type: 'enum', values: ['eat_in', 'take_away', 'delivery'] },
    mandatoryCustomer: { type: 'bool' },
    payButtonEnabled: { type: 'bool' },
    printOrderTickets: { type: 'bool' },
    isEnabled: { type: 'bool' },
    ticketLimit:{type:'int',min:999,max:99999},
    ticketPrefix: { type: 'string', max: 4 },
    licenceKey: { type: 'string', readonly: true },
    licenceStatus: { type: 'string', readonly: true },
  },
};

export const TaxRateDef: EntityDef = {
  table: 'tax_rates',
  name: 'tax_rate',
  softDelete: 'is_deleted',
  fields: {
    name: { type: 'string', required: true, max: 80 },
    description: { type: 'string', max: 300 },
    percentage: { type: 'number', required: true, min: 0, max: 100, immutable: true },
    taxCode: { type: 'string', max: 20 },
  },
};

export const TaxGroupDef: EntityDef = {
  table: 'tax_groups',
  name: 'tax_group',
  softDelete: 'is_deleted',
  fields: {
    name: { type: 'string', required: true, max: 80 },
    kind: { type: 'enum', values: ['standard', 'combined'] },
    taxRateIds: { type: 'uuid[]', required: true },
  },
};

export const TenderTypeDef: EntityDef = {
  table: 'tender_types',
  name: 'tender_type',
  orderBy: 'till_order, name',
  fields: {
    name: { type: 'string', required: true, max: 60 },
    description: { type: 'string', max: 300 },
    colour: { type: 'colour' },
    tillOrder: { type: 'int', min: 0 },
    roundingStep:{type:'int',min:0,max:50},surchargePercent:{type:'number',min:0,max:3},benefit:{type:'enum',values:['snap','cash']},
    serverBanked:{type:'bool'},
    standalone: { type: 'bool' },
    accountKind:{type:'enum',values:['credit','note','points','voucher','gift']},
    classification: { type: 'enum', values: ['cash', 'card', 'other'], required: true },
    isIntegrated: { type: 'bool' },
    showInOtherTenders: { type: 'bool' },
    isEnabled: { type: 'bool' },
  },
};

export const RefundReasonDef: EntityDef = {
  table: 'refund_reasons',
  name: 'refund_reason',
  softDelete: 'is_deleted',
  orderBy: 'name',
  fields: {
    name: { type: 'string', required: true, max: 80 },
    description: { type: 'string', max: 300 },
    returnToStock: { type: 'bool' },
  },
};

export const DiscountReasonDef: EntityDef = {
  table: 'discount_reasons',
  name: 'discount_reason',
  softDelete: 'is_deleted',
  orderBy: 'name',
  fields: {
    name: { type: 'string', required: true, max: 80 },
    defaultPercentage: { type: 'number', min: 0, max: 100 },
  },
};

export const CashReasonDef: EntityDef = {
  table: 'cash_reasons',
  name: 'cash_reason',
  softDelete: 'is_deleted',
  orderBy: 'kind, name',
  fields: {
    kind: { type: 'enum', values: ['no_sale', 'petty_cash', 'float_adjust', 'void'], required: true },
    name: { type: 'string', required: true, max: 80 },
  },
};

export const OrderChannelDef: EntityDef = {
  table: 'order_channels',
  name: 'order_channel',
  orderBy: 'name',
  fields: { name: { type: 'string', required: true, max: 60 } },
};

export const CourseDef: EntityDef = {
  table: 'courses',
  name: 'course',
  orderBy: 'course_number',
  fields: { name: { type: 'string', required: true, max: 60 }, courseNumber: { type: 'int', min: 1, max: 99 } },
};

export const SupplierDef: EntityDef = {
  table: 'suppliers',
  name: 'supplier',
  orderBy: 'name',
  search: ['name', 'email_address', 'reference_code'],
  fields: {
    name: { type: 'string', required: true, max: 120 },
    description: { type: 'string', max: 500 },
    address1: { type: 'string', max: 200 },
    address2: { type: 'string', max: 200 },
    town: { type: 'string', max: 100 },
    county: { type: 'string', max: 100 },
    postCode: { type: 'string', max: 20 },
    contactNumber: { type: 'string', max: 40 },
    contactNumber2: { type: 'string', max: 40 },
    emailAddress: { type: 'string', max: 200 },
    type: { type: 'string', max: 60 },
    referenceCode: { type: 'string', max: 60 },
  },
};

export const BrandDef: EntityDef = {
  table: 'brands',
  name: 'brand',
  orderBy: 'name',
  fields: { name: { type: 'string', required: true, max: 80 } },
};

export const CategoryDef: EntityDef = {
  table: 'categories',
  name: 'category',
  softDelete: 'is_deleted',
  orderBy: 'sort_position, name',
  search: ['name'],
  fields: {
    name: { type: 'string', required: true, max: 80 },
    description: { type: 'string', max: 500 },
    parentId: { type: 'uuid' },
    reportCategoryId: { type: 'uuid' },
    orderChannelIds: { type: 'uuid[]' },
    courseId: { type: 'uuid' },
    imageUrl:{type:'string',max:1000},
    isWet: { type: 'bool' },
    buttonColour: { type: 'colour' },
    sortPosition: { type: 'int' },
    nominalCode: { type: 'string', max: 40 },
    showOnTill: { type: 'bool' },
    ageRestriction: { type: 'int', min: 0, max: 99 },
    popupNote: { type: 'string', max: 500 },
    updatedAt: { type: 'string', readonly: true },
  },
};

export const ProductDef: EntityDef = {
  table: 'products',
  name: 'product',
  softDelete: 'is_archived',
  orderBy: 'sort_position, name',
  search: ['name', 'barcode', 'sku', 'order_code'],
  fields: {
    name: { type: 'string', required: true, max: 120 },
    description: { type: 'string', max: 1000 },
    categoryId: { type: 'uuid' },
    // BL036: product type cannot be changed after creation.
    productType: { type: 'enum', values: ['standard', 'weighed', 'measured'], immutable: true },
    salePrice: { type: 'money', required: true, min: 0 },
    isSalePriceIncTax: { type: 'bool' },
    eatOutPrice: { type: 'money', min: 0 },
    isEatOutPriceIncTax: { type: 'bool' },
    costPrice: { type: 'money', min: 0 },
    isCostPriceIncTax: { type: 'bool' },
    saleTaxGroupId: { type: 'uuid' },
    eatOutTaxGroupId: { type: 'uuid' },
    barcode: { type: 'string', max: 64 },
    sku: { type: 'string', max: 64 },
    brandId: { type: 'uuid' },
    supplierId: { type: 'uuid' },
    buttonColour: { type: 'colour' },
    size: { type: 'string', max: 40 },
    colour: { type: 'string', max: 40 },
    sellOnTill: { type: 'bool' },
    sellOnWeb: { type: 'bool' },
    sortPosition: { type: 'int' },
    rrp: { type: 'money', min: 0 },
    orderCode: { type: 'string', max: 64 },
    articleCode: { type: 'string', max: 64 },
    popupNote: { type: 'string', max: 500 },
    containerFee:{type:'money',min:0},
    tareWeight: { type: 'number', min: 0 },
    ageRestriction: { type: 'int', min: 0, max: 99 },
    isVariablePrice: { type: 'bool' },
    imageUrl:{type:'string',max:1000},benefit:{type:'enum',values:['snap','cash']},
    isTaxExemptable: { type: 'bool' },
    bundleMinutes:{type:'int',min:0,max:100000},giftCard:{type:'bool'},
    lottery: { type: 'bool' },
    loyaltyPoints: { type: 'int', min: 0 },
    excludeFromLoyalty: { type: 'bool' },
    unitOfSale: { type: 'string', max: 20 },
    unitOfPurchase: { type: 'string', max: 20 },
    unitsPerPurchase: { type: 'number', min: 0 },
    variantGroupId: { type: 'uuid' },
    variantGroupName: { type: 'string', max: 120 },
    masterProductId: { type: 'uuid' },
    masterQuantity: { type: 'number', min: 0.001, max: 100000 },
    trackStock: { type: 'bool' },
    isArchived: { type: 'bool' },
    updatedAt: { type: 'string', readonly: true },
  },
};

export const MultipleChoiceGroupDef: EntityDef = {
  table: 'multiple_choice_groups',
  name: 'multiple_choice_group',
  orderBy: 'till_order, name',
  fields: {
    name: { type: 'string', required: true, max: 80 },
    description: { type: 'string', max: 300 },
    minSelection: { type: 'int', min: 0, max: 50 },
    maxSelection: { type: 'int', min: 1, max: 50 },
    tillOrder: { type: 'int' },
    options: { type: 'json' },
    updatedAt: { type: 'string', readonly: true },
  },
};

export const RoleDef: EntityDef = {
  table: 'roles',
  name: 'role',
  orderBy: 'name',
  fields: {
    name: { type: 'string', required: true, max: 80 },
    description: { type: 'string', max: 300 },
    permissions: { type: 'json' },
  },
};

export const StaffDef: EntityDef = {
  table: 'staff',
  name: 'staff',
  orderBy: 'name',
  search: ['name', 'reference_code'],
  fields: {
    name: { type: 'string', required: true, max: 120 },
    roleId: { type: 'uuid', required: true },
    mainLocationId: { type: 'uuid' },
    showAtAllLocations: { type: 'bool' },
    locationIds: { type: 'uuid[]' },
    hourlyRate: { type: 'money', min: 0 },
    referenceCode: { type: 'string', max: 60 },
    isMinor: { type: 'bool' },
    isActive: { type: 'bool' },
  },
};

export const CustomerTypeDef: EntityDef = {
  table: 'customer_types',
  name: 'customer_type',
  orderBy: 'name',
  fields: {
    name: { type: 'string', required: true, max: 80 },
    description: { type: 'string', max: 300 },
    discount: { type: 'number', min: 0, max: 100 },
    defaultExpiryDays: { type: 'int', min: 0 },
    defaultMaxCredit: { type: 'money', min: 0 },
  },
};

export const CustomerDef: EntityDef = {
  table: 'customers',
  name: 'customer',
  orderBy: 'surname, forename',
  search: ['forename', 'surname', 'business_name', 'email_address', 'contact_number', 'card_number'],
  fields: {
    title: { type: 'string', max: 20 },
    forename: { type: 'string', max: 80 },
    surname: { type: 'string', max: 80 },
    businessName: { type: 'string', max: 120 },
    dateOfBirth: { type: 'date' },
    expiryDate: { type: 'date' },
    notes: { type: 'string', max: 1000 },
    contactNumber: { type: 'string', max: 40 },
    contactNumber2: { type: 'string', max: 40 },
    emailAddress: { type: 'string', max: 200 },
    customerTypeId: { type: 'uuid' },
    maxCredit: { type: 'money', min: 0 },
    currentBalance: { type: 'money', readonly: true },
    cardNumber: { type: 'string', max: 64 },
    minutes:{type:'int',readonly:true},stamps:{type:'int',readonly:true},voucherBalance:{type:'money',readonly:true},
    currentPoints: { type: 'int', readonly: true },
    signUpLocationId: { type: 'uuid' },
    marketingConsent: { type: 'bool' },
    address: { type: 'json' },
    referenceCode: { type: 'string', max: 60 },
  },
};

export const SeatingAreaDef: EntityDef = {
  table: 'seating_areas',
  name: 'seating_area',
  orderBy: 'sort_position, name',
  fields: {
    name: { type: 'string', required: true, max: 60 },
    description: { type: 'string', max: 300 },
    locationId: { type: 'uuid', required: true },
    sortPosition: { type: 'int' },
  },
};

export const SeatingTableDef: EntityDef = {
  table: 'seating_tables',
  name: 'seating_table',
  orderBy: 'name',
  fields: {
    name: { type: 'string', required: true, max: 40 },
    seatingAreaId: { type: 'uuid', required: true },
    shape: { type: 'enum', values: ['square', 'circle', 'star'] },
    seats: { type: 'int', min: 1, max: 100 },
    posX: { type: 'int', min: 0, max: 5000 },
    posY: { type: 'int', min: 0, max: 5000 },
    width: { type: 'int', min: 20, max: 1000 },
    height: { type: 'int', min: 20, max: 1000 },
  },
};

export const PrinterDef: EntityDef = {
  table: 'printers',
  name: 'printer',
  orderBy: 'name',
  fields: {
    name: { type: 'string', required: true, max: 80 },
    locationId: { type: 'uuid', required: true },
    deviceId: { type: 'uuid' },
    brand: { type: 'string', max: 60 },
    role: { type: 'enum', values: ['receipt', 'order', 'label'] },
    connectionType: { type: 'enum', values: ['usb', 'ethernet', 'bluetooth', 'serial', 'virtual', 'builtin'] },
    ipAddress: { type: 'string', max: 64 },
    port: { type: 'int', min: 1, max: 65535 },
    bridgeDeviceId: { type: 'string', max: 80 },
    channels: { type: 'json' },
    isEnabled: { type: 'bool' },
  },
};

export const NotePresetDef: EntityDef = {
  table: 'note_presets',
  name: 'note_preset',
  orderBy: 'sort_position, name',
  fields: {
    name: { type: 'string', required: true, max: 120 },
    categoryIds: { type: 'uuid[]' },
    sortPosition: { type: 'int' },
  },
};

export const ServiceStageDef: EntityDef = {
  table: 'service_stages',
  name: 'service_stage',
  orderBy: 'sort_position, name',
  fields: {
    name: { type: 'string', required: true, max: 60 },
    colour: { type: 'colour' },
    alertMinutes: { type: 'int', min: 0, max: 1440 },
    locationId: { type: 'uuid' },
    sortPosition: { type: 'int' },
  },
};

export const PromotionDef: EntityDef = {
  table: 'promotions',
  name: 'promotion',
  orderBy: 'priority, name',
  search: ['name'],
  fields: {
    name: { type: 'string', required: true, max: 120 },
    promotionType: { type: 'enum', required: true, values: ['x_for_y', 'x_for_price', 'percentage', 'meal_deal'] },
    isEnabled: { type: 'bool' },
    priority: { type: 'int', min: 1, max: 99 },
    buyQuantity: { type: 'int', min: 1, max: 100 },
    payQuantity: { type: 'int', min: 0, max: 100 },
    price: { type: 'money', min: 0 },
    percentage: { type: 'number', min: 0, max: 100 },
    scope: { type: 'enum', values: ['all', 'category', 'product'] },
    categoryIds: { type: 'uuid[]' },
    productIds: { type: 'uuid[]' },
    mixAndMatch: { type: 'bool' },
    isExclusive: { type: 'bool' },
    startDate: { type: 'date' },
    endDate: { type: 'date' },
    startTime: { type: 'string', max: 5 },
    endTime: { type: 'string', max: 5 },
    days: { type: 'json' },
    dining: { type: 'enum', values: ['all', 'eat_in', 'eat_out'] },
    customerTypeIds: { type: 'uuid[]' },
    locationIds: { type: 'uuid[]' },
    mealGroups: { type: 'json' },
  },
};

export const PriceBandDef: EntityDef = {
  table: 'price_bands',
  name: 'price_band',
  orderBy: 'priority, name',
  fields: {
    name: { type: 'string', required: true, max: 120 },
    priority: { type: 'int', min: 1, max: 99 },
    isEnabled: { type: 'bool' },
    adjustPercentage: { type: 'number', min: -100, max: 1000 },
    locationIds: { type: 'uuid[]' },
    deviceGroup: { type:'string', max:80 },
    deviceIds: { type: 'uuid[]' },
    days: { type: 'json' },
    startTime: { type: 'string', max: 5 },
    endTime: { type: 'string', max: 5 },
    startDate: { type: 'date' },
    endDate: { type: 'date' },
  },
};

/**
 * Role permissions from the "User Roles & Permissions" tab. Boolean flags plus numeric limits.
 * Limits are in minor units (amounts) or percent; null/undefined = no limit.
 */
export const PERMISSION_FLAGS = [
  'canAccessTill',
  'canAccessBackOffice',
  'isAdminOnTill',
  'canRefundItems',
  'canAccessTablePlan',
  'canApplyBasketDiscounts',
  'canApplyItemDiscounts',
  'canSendStock',
  'canReceiveStock',
  'canStockTake',
  'canUnrestrictedStockTake',
  'canUsePayouts',
  'canDisableServiceCharge',
  'canUseNoSale',
  'canUsePettyCash',
  'canAdjustFloat',
  'canAccessTillAdminOptions',
  'canRunEndOfDay',
  'canSeeEndOfDayReport',
  'canVoidItems',
  'canDeleteUnorderedItems',
  'canClearTransaction',
  'canHoldTransaction',
  'canManuallySelectCustomer',
  'canAccessCustomers',
  'canEditCustomerPoints',
  'canTipOutSelf',
  'canTipOutOthers',
  'canChangeTabSpendAmount',
  'canServerBank',
  'canAccessMiscProducts',
  'canRemoveFromTable',
  'canUnlockDeviceViaPin',
  'canAdjustStock',
] as const;

export const PERMISSION_LIMITS = [
  'maxRefundAmount',
  'maxItemDiscountAmount',
  'maxItemDiscountPercentage',
  'maxBasketDiscountAmount',
  'maxBasketDiscountPercentage',
  'maxCustomerCreditLimit',
] as const;

export type PermissionFlag = (typeof PERMISSION_FLAGS)[number];
export type PermissionLimit = (typeof PERMISSION_LIMITS)[number];
export type Permissions = Partial<Record<PermissionFlag, boolean>> & Partial<Record<PermissionLimit, number | null>>;

export const ALL_PERMISSIONS: Permissions = Object.fromEntries(PERMISSION_FLAGS.map((f) => [f, true])) as Permissions;

/** Recommended default roles (merchants can edit them freely). */
export const DEFAULT_ROLES: Array<{ name: string; description: string; permissions: Permissions }> = [
  { name: 'Owner / Admin', description: 'Full access to till and Back Office', permissions: { ...ALL_PERMISSIONS } },
  {
    name: 'Manager',
    description: 'Runs the shop floor; no unrestricted stock take',
    permissions: {
      ...ALL_PERMISSIONS,
      canUnrestrictedStockTake: false,
      maxItemDiscountPercentage: 50,
      maxBasketDiscountPercentage: 50,
    },
  },
  {
    name: 'Cashier / Server',
    description: 'Sells, holds and deletes unordered lines',
    permissions: {
      canAccessTill: true,
      canHoldTransaction: true,
      canClearTransaction: true,
      canDeleteUnorderedItems: true,
      canManuallySelectCustomer: true,
      canAccessCustomers: true,
      canAccessTablePlan: true,
      canApplyItemDiscounts: true,
      maxItemDiscountPercentage: 10,
      canStockTake: true,
    },
  },
];

/** Normalises a stored permissions object: only known keys, booleans and numeric limits. */
export function normalisePermissions(input: unknown): Permissions {
  const src = (input && typeof input === 'object' ? input : {}) as Record<string, unknown>;
  const out: Record<string, boolean | number | null> = {};
  for (const f of PERMISSION_FLAGS) out[f] = src[f] === true;
  for (const l of PERMISSION_LIMITS) {
    const v = src[l];
    out[l] = typeof v === 'number' && Number.isFinite(v) && v >= 0 ? v : null;
  }
  return out as Permissions;
}

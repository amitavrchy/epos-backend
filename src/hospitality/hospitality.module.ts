import { Controller, Get, Module, NotFoundException, Param, Query } from '@nestjs/common';
import { DatabaseService } from '../database/database.service.js';
import { AllowTokens, type AuthContext, Ctx } from '../auth/auth-context.js';
import { crudController } from '../common/crud.controller.js';
import { LocationDef, SeatingAreaDef, SeatingTableDef } from '../common/entities.js';
import { isUuid, toApi } from '../common/entity.js';

/** Table plan editing happens in Back Office (BL059: edited on laptop only). */
const SeatingAreaCrud = crudController({ path: 'v1/TablePlan/SeatingAreas', def: SeatingAreaDef, refs: { locationId: LocationDef }, filters: ['locationId'] });
const SeatingTableCrud = crudController({ path: 'v1/TablePlan/SeatingTables', def: SeatingTableDef, refs: { seatingAreaId: SeatingAreaDef }, filters: ['seatingAreaId'] });

@Controller('v1/TablePlan')
export class TablePlanController {
  constructor(private readonly db: DatabaseService) {}

  /** Seating areas with tables and their live status (free / occupied) for a location (F107, S004/S005). */
  @Get()
  @AllowTokens('user', 'staff', 'device')
  plan(@Ctx() ctx: AuthContext, @Query('locationId') locationId?: string) {
    return this.load(ctx, ctx.locationId ?? locationId);
  }

  @Get('Location/:locationId')
  @AllowTokens('user', 'staff', 'device')
  byLocation(@Ctx() ctx: AuthContext, @Param('locationId') locationId: string) {
    return this.load(ctx, locationId);
  }

  private async load(ctx: AuthContext, locationId?: string) {
    let loc = locationId;
    if (!isUuid(loc)) {
      const [d] = await this.db.query('SELECT id FROM locations WHERE business_id = $1 ORDER BY is_default DESC, created_at LIMIT 1', [ctx.businessId]);
      loc = d?.id;
    }
    const [l] = await this.db.query('SELECT id, name, show_tabs, number_of_tabs, tab_spend_limit FROM locations WHERE id = $1 AND business_id = $2', [loc, ctx.businessId]);
    if (!l) throw new NotFoundException('location not found');
    const areas = await this.db.query('SELECT * FROM seating_areas WHERE location_id = $1 AND business_id = $2 ORDER BY sort_position, name', [l.id, ctx.businessId]);
    const tables = await this.db.query(
      `SELECT st.*, t.id AS transaction_id, t.total, t.covers, t.created_at AS opened_at, t.staff_id, s.name AS staff_name, t.status AS transaction_status, t.service_stage_id, t.service_stage_at
         FROM seating_tables st JOIN seating_areas sa ON sa.id = st.seating_area_id
         LEFT JOIN transactions t ON t.table_id = st.id AND t.status IN ('open','held','ordered')
         LEFT JOIN staff s ON s.id = t.staff_id
        WHERE sa.location_id = $1 AND st.business_id = $2 ORDER BY st.name`,
      [l.id, ctx.businessId],
    );
    return {
      location: toApi(l),
      seatingAreas: areas.map((a) => ({
        ...toApi(a),
        tables: tables
          .filter((t) => t.seating_area_id === a.id)
          .map((t) => ({ ...toApi(t), status: t.transaction_id ? 'occupied' : 'free' })),
      })),
    };
  }
}

@Module({ controllers: [TablePlanController, SeatingAreaCrud, SeatingTableCrud] })
export class HospitalityModule {}

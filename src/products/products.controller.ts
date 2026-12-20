import { Controller, Get } from '@nestjs/common';
import { ProductsService } from './products.service.js';

/** Products, categories, variants, modifiers, prices, barcodes and tax groups. */
@Controller('products')
export class ProductsController {
  constructor(private readonly service: ProductsService) {}

  @Get()
  list() {
    return this.service.list();
  }

  @Get('_status')
  status() {
    return { module: 'products', implemented: false };
  }
}

import type { Product } from '../src/shop/data.ts';
import { MemoryShopData } from '../src/shop/memory.ts';

/** Sample data for tests only: not real DongCheng specs or prices. */
export const DRILL: Product = {
  sku: 'DCJZ2040',
  name: 'Máy khoan pin DongCheng DCJZ2040',
  kind: 'máy',
  specs: '20V; 45Nm; đầu kẹp 13mm; 2 pin 2.0Ah',
  compatible: ['DCPB20'],
  compatibleBrands: [],
  warrantyMonths: 6,
  inBox: 'máy, 2 pin, sạc, hộp nhựa',
  cost: 800_000,
  price: 1_500_000,
  otherCosts: 20_000,
  bandMin: 1_400_000,
  bandMax: 1_600_000,
};

export function shopData(): MemoryShopData {
  const d = new MemoryShopData();
  d.productList = [
    DRILL,
    { ...DRILL, sku: 'DCPB20M', name: 'Pin 20V 2.0Ah chân Makita', kind: 'phụ kiện', specs: '20V; 2.0Ah', compatibleBrands: ['Makita'], cost: 200_000, price: 390_000, bandMin: 0, bandMax: 0, warrantyMonths: 3 },
  ];
  d.policyList = [{ topic: 'đổi trả', text: 'Đổi mới trong 7 ngày nếu lỗi do nhà sản xuất. Hoàn tiền khi sàn chấp nhận yêu cầu trả hàng.' }];
  d.chatRows = [{ conversationId: 'C1', time: '2026-11-23 09:15', channel: 'shopee', from: 'customer', sku: 'DCJZ2040', orderId: '', text: 'Máy khoan được bê tông không shop?' }];
  d.reviewRows = [{ id: 'R1', date: '2026-11-23', channel: 'tiktok', orderId: 'O9', sku: 'DCJZ2040', rating: 2, text: 'Pin yếu' }];
  return d;
}

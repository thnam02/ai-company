# Dữ liệu mẫu cho đội shop (S1)

**Đây là dữ liệu MẪU để thử hệ thống, không phải thông số, giá hay số liệu thật của DongCheng.** Mã SKU bắt đầu bằng `DEMO-`.

Nhập tất cả vào `DATA_DIR/shop.db`:

```bash
npm run shop:import -- apps/server/config/shop-sample
```

Dữ liệu có sẵn vài vấn đề để thử bộ giám sát: ROAS của DEMO-KD20 trên Shopee dưới hòa vốn 3 ngày liền, CTR ngày cuối giảm một nửa, một đánh giá 2★ mới, và một đối thủ hạ giá hơn 10%. Ngày cuối của dữ liệu là 2026-11-23; bộ giám sát bỏ qua dữ liệu cũ hơn 3 ngày (`shop.monitors.maxDataAgeDays`).

Số điện thoại và địa chỉ trong `reviews.csv` và `chats.csv` là cố ý: lệnh nhập xóa chúng trước khi lưu.

Dữ liệu thật: xuất CSV từ Seller Center (hoặc tự điền) với đúng tên cột như các file này. Cột lạ bị bỏ qua và được báo lại; một dòng sai thì cả file không được nhập.

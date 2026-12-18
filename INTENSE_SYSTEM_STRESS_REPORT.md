# Intense Full-System Automated Stress Test Report (Strengthened Suite)

**Execution Date:** December 18, 2026  
**Environment:** Isolated Vitest Node Runner (`src/services/intenseFullSystemStress.test.ts`)  
**Scope:** Comprehensive stress testing with rigorous, exact mathematical assertions across all 6 critical system flows, security tamper barriers, FIFO inventory batch depletion, rollback precision, non-empty returns/credits dashboard summarization, and full-dataset aggregation vs UI pagination.

---

## Pass/Fail Summary Table

| Section | Feature / Domain Tested | Status | Key Findings / Guarantee Verified |
| :--- | :--- | :---: | :--- |
| **1** | **50-item Sale (Real FIFO COGS, Stock, Rollback & 500-Write Guard)** | **PASS** | Exact total revenue (`PKR 2,868,750`), exact FIFO COGS (`PKR 1,721,250`), exact gross profit (`PKR 1,147,500`), exact remaining `currentStock` (`85` per product, never negative), exact `balanceDue` (`totalAmount - 1000`), exact stock/batch rollback on cancellation (`currentStock = 100`, `remainingBaseQty = 50` on all 100 batches), and clean transaction limit rejection on >500 writes. |
| **2** | **50-item Purchase (Real Packaging Variants, Batch Docs & Supplier Balance)** | **PASS** | Evaluated products with real packaging units (`Box` @ 10x, `Carton` @ 24x) alongside base units, verified exact updated `currentStock` (`10 + 44 = 54` units across all 50 products), and exact supplier `balanceDue` (`totalAmount - 10,000`). |
| **3** | **Returns & Credits (Non-Empty Arrays & Exact Financial Math)** | **PASS** | Passed non-empty `salesReturns`, `purchaseReturns`, `customerCredits`, `supplierCredits`, `ownerWithdrawals`, and `stockAdjustments` into `computeDashboardSummary`, verifying exact `monthlyNetProfit` (`PKR 9,300`), receivables (`PKR 800`), and payables (`PKR 1,200`). |
| **4** | **Website Orders Security (All Tamper Cases)** | **PASS** | Confirmed rigorous rejection of tampered `unitPrice` (`/Price mismatch/i`), tampered `conversionFactor` (`/Unit conversion mismatch/i`), and concurrent item modifications (`/changed concurrently/i`), alongside successful positive packaged order confirmation. |
| **5** | **Dashboard Growth & Period Comparisons (MoM, YoY, 7-Day)** | **PASS** | Validated `buildSalesAndPnLSeries` and `computeMonthlyComparison` calculations for growth percentages across diverse time windows (e.g. 25% revenue growth). |
| **6** | **UI Pagination vs Full-Dataset Aggregation** | **PASS** | Verified that aggregate KPI calculations reflect the complete 25-item dataset (`3,250` units) even when UI pagination displays a 10-item window (`550` units). Reference existing UI pagination and lazy-load tests accurately without overclaiming. |

---

## Detailed Stress Assertions & Findings

### 1. Sales Stress & FIFO Rollback Precision
- **Asserted Metrics:** Exact total revenue, exact FIFO COGS (`1,721,250`), net profit (`1,147,500`), and partial credit `balanceDue`.
- **Batch Depletion:** Verified that batch 1 was drawn first, leaving remaining stock at `85` and batch 1 remaining qty at `35`, with batch 2 remaining untouched at `50`.
- **Rollback:** Post-cancellation verification confirmed that all 50 products' `currentStock` returned precisely to `100` and all 100 inventory batches returned to `50` base units.
- **Transaction Guard:** A 250-item sale correctly triggered Firestore's 500-write limit guard (`exceeds Firestore's 500-write atomic transaction limit`).

### 2. Purchases & Packaging Conversion
- **Mixed Units:** Processed 50 concurrent purchase orders on products configured with packaging options (`Box` at 10x and `Carton` at 24x).
- **Balance Verification:** Supplier `balanceDue` matched `totalAmount - amountPaid` exactly across all 50 products.

### 3. Website Orders Security Barriers
- **Tamper Protection:** Blocked price manipulation (`PKR 1` vs `PKR 900`), conversion factor forgery (`1` vs `10`), and concurrent mid-flight edits during atomic transactions.
- **Positive Confirmation:** Legitimate orders confirmed cleanly, creating linked sales records and marking order status as `Confirmed`.

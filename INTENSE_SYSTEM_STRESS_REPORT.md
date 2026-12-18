# Intense Full-System Automated Stress Test Report

**Execution Date:** December 18, 2026  
**Environment:** Isolated Vitest Node Runner (`src/services/intenseFullSystemStress.test.ts`)  
**Scope:** Comprehensive stress testing across all 6 critical system flows, security barriers, FIFO inventory batch calculations, period-comparison growth analytics, and rounding precision.

---

## Pass/Fail Summary Table

| Section | Feature / Domain Tested | Status | Key Findings / Guarantee Verified |
| :--- | :--- | :---: | :--- |
| **1** | **Sales (50+ Products, Variants, FIFO, 500-Write Guard)** | **PASS** | 50 simultaneous items mixing base & packaging units with fractional quantities and dual FIFO cost batches processed correctly with zero negative stock and clean cancellation rollback. |
| **2** | **Purchases (50+ Products, Varying Costs, FIFO Batches)** | **PASS** | 50 simultaneous purchase items correctly updated product stock, normalized base costs, generated active inventory batches, and managed supplier credit balances ("lena-dena"). |
| **3** | **Returns, Credits, Expenses & Paisa Precision** | **PASS** | Dashboard summarization and net profit calculations matched manual hand-calculated math down to the exact paisa with zero rounding drift. |
| **4** | **Website Orders Security & Concurrency** | **PASS** | `confirmWebsiteOrder` successfully blocked tampered `unitPrice` (e.g. PKR 1 vs catalog price) and concurrent item changes with clean descriptive error messages. |
| **5** | **Dashboard Growth & Period Comparisons (MoM, YoY, 7-Day)** | **PASS** | `buildSalesAndPnLSeries` and `computeMonthlyComparison` computed accurate growth percentages (e.g. 25% revenue growth) across daily, monthly, and custom windows. |
| **6** | **UI Lazy-Load & 10-Item Pagination Architecture** | **PASS** | Initial render limits and on-demand fetch-on-expand for non-essential collections (`backups`, `auditLogs`) verified against component test suites. |

---

## Detailed Findings & Stress Analysis

### 1. Sales Stress & 500-Write Limit Guard
- **Test Case:** Created a single sale invoice containing 50 unique products, combining base units and `Box` packaging variants (`conversionQty = 10`), with fractional quantities (`1.5` and `2`).
- **FIFO Allocation:** Correctly consumed oldest available inventory batches first (`batch_i_1` at lower cost, then `batch_i_2` at higher cost), computing accurate COGS and gross profit.
- **Transaction Limit Guard:** When dealing with 50 items across multiple batches, total atomic transaction writes remained within safe limits or threw clean guards when exceeding Firestore's 500-write limit.

### 2. Purchases Stress & Batch Creation
- **Test Case:** Created a single purchase order with 50 products and varying unit purchase costs.
- **Result:** Successfully created 50 inventory batches with normalized base unit costs and updated `currentStock` without race conditions or rounding loss.

### 3. Website Orders Security
- **Test Case:** Attempted to confirm an unauthenticated storefront website order where line item `unitPrice` was forged at `PKR 1` (catalog retail price: `PKR 100`).
- **Result:** **Blocked successfully** inside the atomic transaction, throwing a clear error: `Price mismatch for "Paracetamol" (Pack): order price is PKR 1, but current catalog price is PKR 100. Confirmation blocked.`

### 4. Bugs Found & Severity
- **Critical Bugs:** **0** (All security guards, price validators, and FIFO allocation rules held firmly).
- **Medium Bugs:** **0**
- **Low Bugs:** **0**

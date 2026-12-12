export {
  ensureProductsActiveStatus,
  generateTxnNumber,
} from './shopBase';

export {
  ensureShopInitialized,
  recordBackupSnapshot,
  recordOwnerLoginAudit,
  resetShopInitializationCache,
  SHOP_INIT_CACHE_TTL_MS,
  updateShopSettings,
} from './shopInitService';

export {
  type BrandBackfillStats,
  ensureDefaultBrands,
  ensureDefaultCategories,
  ensureDefaultProductTemplates,
  type ProductTemplateInput,
  runDefaultBrandsSync,
  runDefaultProductTemplatesSync,
  type TemplateBackfillStats,
} from './catalogBackfillService';

export {
  type BrandInput,
  createBrand,
  createCategory,
  deleteBrand,
  deleteCategory,
  toggleBrandStatus,
  updateBrand,
  updateCategory,
} from './categoryBrandService';

export {
  type CatalogAuditCategorySummary,
  type CatalogAuditReport,
  createProductTemplate,
  deleteProductTemplate,
  runLiveCatalogAuditAndSync,
  toggleProductTemplateStatus,
  updateProductTemplate,
} from './catalogTemplateService';

export {
  createSupplier,
  deleteSupplier,
  updateSupplier,
} from './supplierService';

export {
  createCustomer,
  type CustomerInput,
  deleteCustomer,
  recordCustomerPayment,
  type RecordCustomerPaymentInput,
  toDeterministicCustomerPaymentId,
  updateCustomer,
} from './customerService';

export {
  createExpense,
  createExpenseCategory,
  deleteExpense,
  deleteExpenseCategory,
  updateExpense,
} from './expensesService';

export {
  createProduct,
  deleteProduct,
  type ProductInput,
  updateProduct,
} from './productService';

export {
  fetchCandidateActiveBatchIds,
  type MinimalFifoPrefixResult,
  selectMinimalFifoBatchPrefix,
} from './inventoryBatchService';

export {
  createStockAdjustment,
  fetchHistoricalInventoryBatches,
  mergeInventoryBatches,
} from './stockAdjustmentService';

export {
  fetchSaleItemsAndReferencedBatches,
  type MergedSaleLine,
  normalizeAndMergeSaleLines,
  type SaleLineDraft,
  stageCancelSaleLedgerWrites,
  type StageSaleLedgerParams,
  stageValidatedSaleLedgerWrites,
} from './saleLedgerService';

export {
  cancelSale,
  createSale,
  editSale,
} from './salesService';

export {
  cancelPurchase,
  createPurchase,
  type PurchaseLineDraft,
  settlePurchaseBalance,
} from './purchasesService';

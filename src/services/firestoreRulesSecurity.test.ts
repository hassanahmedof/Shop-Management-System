// @vitest-environment node
import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { dirtyDozenCases } from '../../firestore.rules.test';

const RULES_PATH = path.resolve(process.cwd(), 'firestore.rules');
const rulesText = fs.readFileSync(RULES_PATH, 'utf8');

function extractBlock(source: string, headerPattern: RegExp): string {
  const match = headerPattern.exec(source);
  if (!match || match.index === undefined) {
    throw new Error(`Could not find block matching ${headerPattern}`);
  }
  const openIdx = source.indexOf('{', match.index + match[0].length);
  if (openIdx === -1) {
    throw new Error(`Could not find opening brace for ${headerPattern}`);
  }
  let depth = 0;
  let inSingleQuote = false;
  for (let i = openIdx; i < source.length; i += 1) {
    const ch = source[i];
    if (inSingleQuote) {
      if (ch === '\\') {
        i += 1;
        continue;
      }
      if (ch === "'") inSingleQuote = false;
      continue;
    }
    if (ch === "'") {
      inSingleQuote = true;
      continue;
    }
    if (ch === '/' && source[i + 1] === '/') {
      const nl = source.indexOf('\n', i);
      if (nl === -1) break;
      i = nl;
      continue;
    }
    if (ch === '{') depth += 1;
    else if (ch === '}') {
      depth -= 1;
      if (depth === 0) {
        return source.slice(match.index, i + 1);
      }
    }
  }
  throw new Error(`Unbalanced braces for ${headerPattern}`);
}

describe('firestore.rules security invariants & lookup optimizations', () => {
  it('retains the full Dirty Dozen + storefront/staff/wholesale/receivable adversarial matrix', () => {
    expect(dirtyDozenCases.length).toBeGreaterThanOrEqual(31);
    expect(dirtyDozenCases.every((c) => c.expected === 'PERMISSION_DENIED')).toBe(true);
  });

  it('keeps default-deny catch-all and non-deletable /shops/{shopId} tenant root', () => {
    expect(rulesText).toMatch(/match \/\{document=\*\*\} \{\s*allow read, write: if false;\s*\}/);
    const shopsBlock = extractBlock(rulesText, /match \/shops\/\{shopId\}/);
    // Top-level delete rule on shops/{shopId} must remain disabled
    const deleteMatch = shopsBlock.match(/allow delete:\s*if\s*([^;]+);/);
    expect(deleteMatch?.[1].trim()).toBe('false');
  });

  it('removes redundant auth checks in isAddedAdminOf and orders cheap self-ID checks before rule lookups', () => {
    const isAddedAdminFn = extractBlock(rulesText, /function isAddedAdminOf\(shopId\)/);
    expect(isAddedAdminFn).not.toContain('isOwnerAuthUser()');
    expect(isAddedAdminFn).not.toContain('isNotStaffAccount(');
    // Still called strictly inside isOwner(shopId) AFTER isOwnerAuthUser() && isNotStaffAccount(request.auth.uid)
    const isOwnerFn = extractBlock(rulesText, /function isOwner\(shopId\)/);
    expect(isOwnerFn).toContain('isOwnerAuthUser()');
    expect(isOwnerFn).toContain('isNotStaffAccount(request.auth.uid)');
    expect(isOwnerFn).toContain('isAddedAdminOf(shopId)');
    // Nowhere else may call isAddedAdminOf directly
    const outsideCalls = rulesText.match(/isAddedAdminOf\(/g) || [];
    expect(outsideCalls).toHaveLength(2); // definition + single call in isOwner

    const staffAuthMapBlock = extractBlock(rulesText, /match \/staffAuthMap\/\{authUid\}/);
    const getRule = staffAuthMapBlock.match(/allow get:[\s\S]*?;/)?.[0] || '';
    expect(getRule.indexOf('isStaffPasswordUser() && request.auth.uid == authUid')).toBeLessThan(
      getRule.indexOf('isOwner(existing().shopId)')
    );

    const usersBlock = extractBlock(rulesText, /match \/users\/\{userId\}/);
    for (const op of ['allow get:', 'allow create:', 'allow update:']) {
      const idx = usersBlock.indexOf(op);
      const stmt = usersBlock.slice(idx, usersBlock.indexOf(';', idx));
      expect(stmt.indexOf('userId == request.auth.uid')).toBeLessThan(stmt.indexOf('isNotStaffAccount('));
    }

    const adminsBlock = extractBlock(rulesText, /match \/admins\/\{adminUid\}/);
    const adminCreate = adminsBlock.slice(
      adminsBlock.indexOf('allow create:'),
      adminsBlock.indexOf(';', adminsBlock.indexOf('allow create:'))
    );
    expect(adminCreate.indexOf('adminUid == request.auth.uid')).toBeLessThan(
      adminCreate.indexOf('isNotStaffAccount(')
    );
  });

  it('preserves shopExists() on all tenant-scoped create rules while removing redundant shopExists() on existing-doc get/update/delete', () => {
    const shopsBlock = extractBlock(rulesText, /match \/shops\/\{shopId\}/);
    // Root lookup/auth creation rules must still require shopExists(incoming().shopId)
    for (const rootCol of ['adminLookup', 'adminAuthMap', 'staffLookup', 'staffAuthMap']) {
      const block = extractBlock(rulesText, new RegExp(`match \\/${rootCol}\\/\\{[^}]+\\}`));
      const createStmt = block.slice(block.indexOf('allow create:'), block.indexOf(';', block.indexOf('allow create:')));
      expect(createStmt).toContain('shopExists(incoming().shopId)');
    }

    // Subcollection blocks under /shops/{shopId} (excluding outer /shops/{shopId} itself and nested /items)
    const subMatches = Array.from(
      shopsBlock.matchAll(/match \/([a-zA-Z]+)\/\{([a-zA-Z]+)\}/g)
    ).filter((m) => m[1] !== 'shops' && m[1] !== 'items');
    expect(subMatches.length).toBeGreaterThanOrEqual(25);

    for (const m of subMatches) {
      const subName = m[1];
      const subBlock = extractBlock(shopsBlock, new RegExp(`match \\/${subName}\\/\\{${m[2]}\\}`));
      const createStmt = subBlock.slice(
        subBlock.indexOf('allow create:'),
        subBlock.indexOf(';', subBlock.indexOf('allow create:'))
      );
      if (subName === 'staffSales') {
        expect(createStmt, 'staffSales allow create must verify staffCanAddSales(shopId)').toContain('staffCanAddSales(shopId)');
      } else {
        expect(createStmt, `${subName} allow create must verify shopExists(shopId)`).toContain('shopExists(shopId)');
      }

      for (const op of ['allow get:', 'allow update:', 'allow delete:']) {
        const opIdx = subBlock.indexOf(op);
        if (opIdx === -1) continue;
        // For outer match blocks containing nested match (e.g. websiteOrders/items), inspect only top-level rule before nested match
        const nestedIdx = subBlock.indexOf('match /', 10);
        if (nestedIdx !== -1 && opIdx > nestedIdx) continue;
        const stmt = subBlock.slice(opIdx, subBlock.indexOf(';', opIdx));
        expect(stmt, `${subName} ${op} should not pay redundant shopExists(shopId)`).not.toContain('shopExists(');
      }
    }
  });

  it('keeps zero-lookup staff list queries, ownerUid tenant isolation, PII protection, and immutable ledgers intact', () => {
    const staffCatalogBlock = extractBlock(rulesText, /match \/staffCatalog\/\{productId\}/);
    const staffCatalogList = staffCatalogBlock.slice(
      staffCatalogBlock.indexOf('allow list:'),
      staffCatalogBlock.indexOf(';', staffCatalogBlock.indexOf('allow list:'))
    );
    expect(staffCatalogList).toContain('isStaffPasswordUser()');
    expect(staffCatalogList).toContain('allowedStaffUids');
    expect(staffCatalogList).not.toContain('get(');
    expect(staffCatalogList).not.toContain('exists(');

    const staffSalesBlock = extractBlock(rulesText, /match \/staffSales\/\{saleId\}/);
    const staffSalesList = staffSalesBlock.slice(
      staffSalesBlock.indexOf('allow list:'),
      staffSalesBlock.indexOf(';', staffSalesBlock.indexOf('allow list:'))
    );
    expect(staffSalesList).toContain('isStaffPasswordUser()');
    expect(staffSalesList).toContain('existing().staffAuthUid == request.auth.uid');
    expect(staffSalesList).not.toContain('get(');
    expect(staffSalesList).not.toContain('exists(');

    // Audit logs, stock movements, purchase returns & owner withdrawals remain non-updatable & non-deletable
    const auditBlock = extractBlock(rulesText, /match \/auditLogs\/\{logId\}/);
    expect(auditBlock).toMatch(/allow update, delete:\s*if false;/);
    expect(auditBlock).toContain("incoming().action == 'STAFF_LOGIN'");
    const movementsBlock = extractBlock(rulesText, /match \/stockMovements\/\{movementId\}/);
    expect(movementsBlock).toMatch(/allow update, delete:\s*if false;/);
    const returnsBlock = extractBlock(rulesText, /match \/purchaseReturns\/\{returnId\}/);
    expect(returnsBlock).toMatch(/allow update, delete:\s*if false;/);
    const withdrawalsBlock = extractBlock(rulesText, /match \/ownerWithdrawals\/\{withdrawalId\}/);
    expect(withdrawalsBlock).toMatch(/allow update, delete:\s*if false;/);
    const creditsBlock = extractBlock(rulesText, /match \/supplierCredits\/\{creditId\}/);
    expect(creditsBlock).toContain("incoming().status == 'available'");
    expect(creditsBlock).toContain('incoming().remainingAmount < existing().remainingAmount');
    expect(creditsBlock).toMatch(/allow delete:\s*if false;/);

    // Public websiteOrders listing/deletion stays forbidden; confirmation still enforces atomic existsAfter(sales/...)
    const ordersBlock = extractBlock(rulesText, /match \/websiteOrders\/\{orderId\}/);
    expect(ordersBlock).toContain('existsAfter(/databases/$(database)/documents/shops/$(shopId)/sales/$(incoming().linkedSaleId))');
    const ordersList = ordersBlock.slice(
      ordersBlock.indexOf('allow list:'),
      ordersBlock.indexOf(';', ordersBlock.indexOf('allow list:'))
    );
    expect(ordersList).toContain('isOwner(shopId)');
    expect(ordersList).toContain('staffCanAddSales(shopId)');
    const ordersUpdate = ordersBlock.slice(
      ordersBlock.indexOf('allow update:'),
      ordersBlock.indexOf(';', ordersBlock.indexOf('allow update:'))
    );
    expect(ordersUpdate).toContain('existing().ownerUid == shopId');
    expect(ordersUpdate).toContain('incoming().ownerUid == existing().ownerUid');
    expect(ordersUpdate).toContain('incoming().updatedAt == request.time');
    expect(ordersUpdate).toContain("'status', 'outForDeliveryAt', 'updatedAt'");
    expect(ordersUpdate).toContain('incoming().outForDeliveryAt == request.time');
    expect(ordersUpdate).toContain("'status', 'deliveredAt', 'updatedAt'");
    expect(ordersUpdate).toContain('incoming().deliveredAt == request.time');
    // Ensure non-transition immutable fields are protected via affectedKeys().hasOnly(...) rather than redundant per-field checks
    expect(ordersUpdate).not.toContain("!('shopId' in incoming()) && !('shopId' in existing())");

    const orderUpdateFn = extractBlock(rulesText, /function isValidWebsiteOrderUpdate\(data, shopId\)/);
    expect(orderUpdateFn).toContain("data.keys().hasAll(['ownerUid', 'status', 'updatedAt'])");
    expect(orderUpdateFn).toContain("!('customerNotes' in data) || data.customerNotes == null");
    expect(orderUpdateFn).not.toContain('data.keys().hasOnly(');
    const orderItemsBlock = extractBlock(ordersBlock, /match \/items\/\{itemId\}/);
    const itemsGet = orderItemsBlock.slice(
      orderItemsBlock.indexOf('allow get:'),
      orderItemsBlock.indexOf(';', orderItemsBlock.indexOf('allow get:'))
    );
    expect(itemsGet).not.toContain('shopExists(');
    const itemsCreate = orderItemsBlock.slice(
      orderItemsBlock.indexOf('allow create:'),
      orderItemsBlock.indexOf(';', orderItemsBlock.indexOf('allow create:'))
    );
    expect(itemsCreate).toContain('shopExists(shopId)');
    expect(orderItemsBlock).toMatch(/allow update, delete:\s*if false;/);
  });

  it('enforces whole-rupee validation on customer-facing prices while keeping internal FIFO cost/profit fields decimal-capable', () => {
    const isWholeMoneyFn = extractBlock(rulesText, /function isWholeMoney\(v\)/);
    expect(isWholeMoneyFn).toContain('math.floor(v) == v');
    expect(isWholeMoneyFn).toContain('v is int');

    const productsBlock = extractBlock(rulesText, /match \/products\/\{productId\}/);
    expect(productsBlock).toContain('isWholeMoney(incoming().salePrice)');
    expect(productsBlock).toContain('isWholeMoney(incoming().wholesalePrice)');
    // purchasePrice remains decimal-capable in isValidProduct
    const isValidProductFn = extractBlock(rulesText, /function isValidProduct\(data, shopId\)/);
    expect(isValidProductFn).toContain('data.purchasePrice is number && data.purchasePrice >= 0');
    expect(isValidProductFn).not.toContain('isWholeMoney(data.purchasePrice)');

    const salesBlock = extractBlock(rulesText, /match \/sales\/\{saleId\}/);
    expect(salesBlock).toContain('isWholeMoney(incoming().totalAmount)');
    expect(salesBlock).not.toContain('isWholeMoney(incoming().totalCost)');
    expect(salesBlock).not.toContain('isWholeMoney(incoming().totalProfit)');

    const saleItemsBlock = extractBlock(rulesText, /match \/saleItems\/\{saleItemId\}/);
    expect(saleItemsBlock).toContain('incoming().salePricePerUnit is number && incoming().salePricePerUnit >= 0');
    expect(saleItemsBlock).not.toContain('isWholeMoney(incoming().salePricePerUnit)');
    expect(saleItemsBlock).toContain('isWholeMoney(incoming().lineTotal)');
    expect(saleItemsBlock).not.toContain('isWholeMoney(incoming().lineCost)');
    expect(saleItemsBlock).not.toContain('isWholeMoney(incoming().lineProfit)');

    const purchasesBlock = extractBlock(rulesText, /match \/purchases\/\{purchaseId\}/);
    expect(purchasesBlock).toContain('isWholeMoney(incoming().totalAmount)');
    expect(purchasesBlock).toContain('isWholeMoney(incoming().amountPaid)');
    expect(purchasesBlock).toContain('isWholeMoney(incoming().balanceDue)');

    const expensesBlock = extractBlock(rulesText, /match \/expenses\/\{expenseId\}/);
    expect(expensesBlock).toContain('isWholeMoney(incoming().amount)');

    const orderItemFn = extractBlock(rulesText, /function isValidWebsiteOrderItemDoc\(data, shopId, orderId\)/);
    expect(orderItemFn).toContain('isWholeMoney(data.unitPrice)');
    expect(orderItemFn).toContain('isWholeMoney(data.lineTotal)');
    expect(orderItemFn).toContain('data.lineTotal < data.unitPrice * data.quantity + 1.0');

    // Customer & CustomerPayment ledgers keep split profile/balance rules, immutable payments, and monotonic invoice settlements
    const customersBlock = extractBlock(rulesText, /match \/customers\/\{customerId\}/);
    expect(customersBlock).toContain('isOwner(shopId)');
    expect(customersBlock).toContain("'totalBilled', 'totalPaid', 'outstandingBalance', 'updatedAt'");
    expect(customersBlock).toContain('existing().outstandingBalance == 0');

    const paymentsBlock = extractBlock(rulesText, /match \/customerPayments\/\{paymentId\}/);
    expect(paymentsBlock).toContain('isValidCustomerPayment(incoming(), shopId)');
    expect(paymentsBlock).toMatch(/allow update, delete:\s*if false;/);

    expect(salesBlock).toContain('incoming().balanceDue < existing().balanceDue');
    expect(salesBlock).toContain('incoming().amountPaid > existing().amountPaid');
    expect(salesBlock).toContain('incoming().amountPaid + incoming().balanceDue == existing().totalAmount');
  });
});

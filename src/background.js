export const midnightAlarm = 'warehouse-vwap:utc-midnight';
export const workAlarm = 'warehouse-vwap:next-request';
export const recoveryAlarm = 'warehouse-vwap:background-check';

export const validQuality = quality => Number.isInteger(quality) && quality >= 0 && quality <= 12;
export const validResource = resource => Number.isSafeInteger(resource) && resource > 0;
export const validProducts = products => Array.isArray(products) && products.every(product =>
  validResource(product?.resource) && Array.isArray(product.qualities) &&
  product.qualities.length > 0 && product.qualities.length <= 13 && product.qualities.every(validQuality));

export function verifiedStock(warehouseStock, realm) {
  const stock = warehouseStock?.realms?.[realm];
  const company = warehouseStock?.companies?.[realm];
  if (validResource(warehouseStock?.playerId) && stock?.realm === realm && validResource(stock.companyId) &&
      stock.companyId === company?.companyId &&
      Number.isFinite(stock.observedAt) && stock.observedAt > 0 && stock.observedAt <= 8_640_000_000_000_000 &&
      !(stock.observedAt < warehouseStock.accountSince || stock.observedAt < company.changedAt) &&
      validProducts(stock.products)) return stock;
}

export function formerlyStocked(stock, current = stock?.products ?? []) {
  if (!stock) return [];
  const history = validProducts(stock.formerProducts) ? stock.formerProducts : [];
  const remaining = new Map();
  for (const { resource, qualities } of [...stock.products, ...history]) {
    if (!remaining.has(resource)) remaining.set(resource, new Set());
    const grades = remaining.get(resource);
    for (const quality of qualities) grades.add(quality);
  }
  for (const { resource, qualities } of current) {
    const grades = remaining.get(resource);
    for (const quality of qualities) grades?.delete(quality);
    if (grades?.size === 0) remaining.delete(resource);
  }
  return [...remaining].map(([resource, qualities]) => ({ resource, qualities: [...qualities].sort((a, b) => a - b) }));
}

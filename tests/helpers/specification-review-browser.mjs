export function offlineSpecificationReviewStart(page) {
  return page.getByRole('button', { name: '启动离线评审演示', exact: true });
}

export async function approveSpecificationThroughOfflineReview(page) {
  await offlineSpecificationReviewStart(page).click();
  await page.getByRole('button', { name: '前往联合确认', exact: true }).click();
  await page.getByRole('button', { name: '确认规格与阶段清单并继续', exact: true }).click();
}

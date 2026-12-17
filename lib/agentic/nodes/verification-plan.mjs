// Fast HTTP delivery obtains its plan in the specification step. Keep it
// separate from the product spec and never present it as a completed review.
export function currentTestPlan(ctx) {
  return ctx.designReview?.testPlan ?? ctx.specResult?.httpTestPlan ?? null;
}

export function verificationScope(ctx) {
  return {
    testPlan: currentTestPlan(ctx),
    crossModuleContract: ctx.designReview?.frozenContract ?? ctx.specResult?.frozenContract ?? null,
  };
}

const items = new Set(['listitem', 'row', 'article']);
function itemTextCandidates(definition, contract) {
  const pages = new Map(), candidates = [];
  for (const step of definition.browser?.steps ?? []) {
    if (['goto', 'relaunchBrowser'].includes(step.op)) pages.set(step.session, (step.expectedPath ?? step.path).split('?')[0]);
    const view = contract?.views?.find(view => view.path === pages.get(step.session));
    const item = view?.selectors.find(selector => selector.testId === step.testId && items.has(selector.role));
    if (step.op === 'text' && item && typeof step.value === 'string' && step.value.trim()
      && view.selectors.some(selector => ['button', 'link'].includes(selector.role))) candidates.push({stepId:step.id,itemTestId:item.testId,expected:step.value});
  }
  return candidates;
}

export function browserItemTextFailure({definition,engineeringContract,browserReport}) {
  for(const correction of itemTextCandidates(definition,engineeringContract)) for(const viewport of ['DESKTOP','MOBILE']) {
    const check=browserReport?.checks?.find(check=>check.id===`BROWSER-${viewport}-${correction.stepId}`&&check.passed===false&&check.expected===correction.expected);
    if(!check)continue;
    try {
      const actual=JSON.parse(check.actual);
      if(actual.operation==='text'&&actual.testId===correction.itemTestId&&actual.expected===correction.expected
        &&actual.observed?.count===1&&actual.observed.visible===true&&actual.currentGuardSatisfied===true
        &&typeof actual.observed.text==='string'&&actual.observed.text.startsWith(correction.expected+'\n')
        &&/^(?:删除|编辑|修改|Delete|Edit)(?:\s|$)/iu.test(actual.observed.text.slice(correction.expected.length).trim())) return correction;
    }catch{/* Unverified observations cannot authorize repair. */}
  }
  return null;
}

export function browserItemLocatorFailure({definition,browserReport}) {
  for(const step of definition.browser?.steps??[]) {
    if(step.op!=='click'||!step.itemTestId||!step.sourceText||step.itemIndex!==undefined)continue;
    for(const viewport of ['DESKTOP','MOBILE']) {
      const check=browserReport?.checks?.find(check=>check.id===`BROWSER-${viewport}-${step.id}`&&check.passed===false);
      try {
        const actual=JSON.parse(check?.actual);
        if(actual.operation==='click'&&actual.testId===step.testId&&actual.expected?.control===step.testId
          &&actual.expected.item===step.itemTestId&&actual.expected.label===step.sourceText
          &&actual.currentGuardSatisfied===true&&Number.isSafeInteger(actual.observed?.itemCount)&&actual.observed.itemCount>1
          &&actual.observed.controlCount===0) return {stepId:step.id};
      }catch{/* Only real structured ambiguity authorizes a new checklist. */}
    }
  }
  return null;
}

/** Only an already-approved next ordinal click can supply duplicate cardinality. */
export function compileBrowserMultiplicityProofs(definition) {
  const corrections=[], steps=definition.browser?.steps??[];
  const rewritten=steps.map((step,index)=>{
    if(step.op!=='containsItem'||step.expectedItemCount!==undefined)return step;
    const next=steps.slice(index+1).find(item=>item.session===step.session);
    if(next?.op!=='click'||next.itemTestId!==step.itemTestId||next.sourceText!==step.value
      ||!Number.isSafeInteger(next.itemIndex)||!Number.isSafeInteger(next.expectedItemCount)||next.expectedItemCount<=1||next.itemIndex>=next.expectedItemCount)return step;
    corrections.push({stepId:step.id,operationStepId:next.id,expectedItemCount:next.expectedItemCount});
    return {...step,expectedItemCount:next.expectedItemCount};
  });
  return {definition:corrections.length?{...definition,browser:{...definition.browser,steps:rewritten}}:definition,corrections};
}
export function browserMembershipFailure({definition,browserReport}) {
  for(const correction of compileBrowserMultiplicityProofs(definition).corrections) {
    const step=definition.browser.steps.find(step=>step.id===correction.stepId);
    for(const viewport of ['DESKTOP','MOBILE']) {
      const check=browserReport?.checks?.find(check=>check.id===`BROWSER-${viewport}-${step.id}`&&check.passed===false);
      try{const actual=JSON.parse(check?.actual);
        if(actual.operation==='containsItem'&&actual.testId===step.testId&&actual.expected?.label===step.value
          &&actual.expected.container===step.testId&&actual.expected.item===step.itemTestId&&actual.currentGuardSatisfied===true
          &&actual.observed?.itemCount===correction.expectedItemCount&&actual.observed.targetCount===1&&actual.observed.targetVisible===true)return correction;
      }catch{/* Reports without bound observations cannot authorize a revision. */}
    }
  }
  return null;
}

// These exact pairs can verify already sealed deliveries after a policy change.
export const previousWorkerDeliveryPolicies = Object.freeze([
  // Duplicate-item acceptance release: already consumed and sealed, no new publication.
  Object.freeze({ worker: 'ad2b94aa3c65466c07af32aed2152d9d1f3fca256afa59827d32beda4c02c23d', executor: '4ecc11740b49d67332c541fcdb348c8269e266064c2d754e8d43657edc148540' }),
  // Bounded-checklist generation releases: consumed, signed and sealed deliveries only.
  Object.freeze({ worker: 'dec19be3657a18e6425fd279e1698e2278e4347fe58613295cb0060705caf47d', executor: '9376d33fc8a76eefe0ce0bbcb4a8b0737f2973aad84f836ed6cc6e6c1ea789fa' }),
  Object.freeze({ worker: '98cc17f9c11308edd06c2f6bf66e2d58b9d06993a8834ceb3d3e4703aeea2a9e', executor: '9376d33fc8a76eefe0ce0bbcb4a8b0737f2973aad84f836ed6cc6e6c1ea789fa' }),
  // Temperature initial-result repair: restore already consumed, signed and sealed results only.
  Object.freeze({ worker: '678d82af8c27e44b7f60fb70298acc9242203d8028ffb843bcdac148e6116875',
    executor: 'f160d659c2f2313c7c686b7b09ffd0074e5667c011687d8737cc234310892870' }),
  // main/f706f65, pinned before same-candidate revalidation. Historical seals only.
  Object.freeze({ worker: 'a3551b194be0d412a1d8b013558320967e68f7cee567c0ff11a707135f1ab259',
    executor: 'fbba53a3d6b45e48742e8d459d6591af46d07941f81d16bd82330d11cd1614ec' }),
  // The default workbench release before shared-file integration repair routing.
  Object.freeze({
    worker: 'c8d9758c840e50d8f8152d67166061c85e44c9c0ab085669bf495e347858067a',
    executor: '8a43ce97d12767debfadd6fd29efab2685039bfcd86797c64b012d738c5cf8ff',
  }),
  // The recovery runtime that supplies integration observations under the original frozen checklist.
  Object.freeze({
    worker: '6c897f9bf1ec9bf2896b8211625cb990990314df462667b1e47fa4cb0f8d3c30',
    executor: 'd569181eaa0da3727d086ed111bc4168c81ecd67b29332b1e425a26e5d3ca79a',
  }),
  // The 34f317f deployment with the same executable checks and split evidence classification.
  Object.freeze({
    worker: '87f749694d9255c50a62cb4da0cff7ce194e79dff7fa336eadd7e6f0613904e7',
    executor: '837ae9e87f81a2e30016e359a524e76ba070b4133146d7101656f60d46afdf75',
  }),
  // The deployed context-polling release that sealed work before Codex meeting scheduling changed.
  Object.freeze({
    worker: '10e180beef4c31c4245e5da39bb4fa803c1a17fc073824d66e00f38874dba746',
    executor: 'cdb48d4ae4615c055289fced795e90bb7685270df4070453a280efb18c892217',
  }),
  // The default release before detecting exact rejected Review candidates before application.
  Object.freeze({
    worker: '477041240934e06de2cdc9a1e47883de383a11db41ab4d261e8a46419584ac0f',
    executor: '30a18f4a132f77fe3abffd047fb5a6cbdef84b9087795fdcac2d5f26ec95f758',
    allowPendingSettlement: true,
  }),
  // The default release with resolved behavior separated on initial continuation.
  Object.freeze({
    worker: '3af3296f77e6b6fc5320c0a5e10441373bc7266d66c15a1ec4c662f4920da8c5',
    executor: 'a1f0919d6696036c519cf6907102423145e4c3eda28659ccf381850c898f35bd',
  }),
  // The default Workbench release with scoped repair instructions.
  Object.freeze({
    worker: '3e298f81589374cc018da05549b00d68fd59c68e8149610a6ca09aca9946bc36',
    executor: '8e0a4cf129c8941163c5696d31a6382d72cc0a4ca38f5daf7fc21473189b59ab',
  }),
  // The default Workbench release with strictly same-parent Review continuation.
  Object.freeze({
    worker: 'dce8087e31a21ea8e0175749a1ef5bcfa45f5e58385cbe373e9f46bd9386440b',
    executor: 'bf997b4aac78fd5c6ba3c33b4893f7bbc04186a2ef9a240010505c04ebad8206',
  }),
  // The signed default release that introduced Codex and scoped browser retries.
  Object.freeze({
    worker: '4c3419aa3054fc036d3a2f67620a7bc5c95c94aa2a5b8cb6fb380de3b70fd1c4',
    executor: 'f7b0d1cbc8d3dc33e2d81f52e9f4908fbbea2bb95a14345daf2a7f590393e9ae',
  }),
  // The signed default Workbench release before incremental retries and Codex transport.
  Object.freeze({
    worker: '62d2db87432334c8b061793bc9d4fd7a70a9eb9b841789248bff1b7545b587f8',
    executor: 'ab95af40d0cc1fb5e696402ed936a13ba44930ea8fa6ff6f2778ab597cdf4920',
  }),
  // The pinned default-port release preceding browser ownership and diagnosis changes.
  Object.freeze({
    worker: 'd65d89f7e88a07e8716337f9c354de6a80411b92133f669df63a7581642b4148',
    executor: '0424b98f976863abaa8a9b8167def6dda85d9cc32829f37e403f1dcc461146d3',
  }),
  // Calculator sealed before browser verification was switched to targeted repairs.
  Object.freeze({
    worker: 'f730d9ccc47ad904ae96f8731a50bd3352d891f0ae04ad58870bb7a750c46033',
    executor: 'd58c9ad2bd4f7c36ea5b3bfd56e2b3e2df688d596251baa88048f480de7d7f78',
  }),
  // Calculator delivery sealed after task-owned browser and HTTP repairs.
  Object.freeze({
    worker: '44a15e611f7474c5c2dedd63fea92f7c67ef01a8753a8b843c325ea5127228ce',
    executor: '96bd2a59b170352744610818e87f784aa6176f88b6aad42e5acf8d9fb4916fff',
  }),
  // Calculator delivery sealed after replaying its original dependency checklist.
  Object.freeze({
    worker: '86e14d0b79c8130c913da778296859feb286902d45f353742cba3b1575c17889',
    executor: 'fddd24695ac0621bdfe2fc8955d11b7657002506af0cebf4f61c441c9370d788',
  }),
  // The first calculator delivery before unified dependency definition compilation.
  Object.freeze({
    worker: 'fa134a8f9c1c54839653408a66d5a468e0148313876a0b07e243b93bce24bd75',
    executor: '3b3c93b901064728b612ec3126d9bd3ab14babce90e889500a944837a3606320',
  }),
  // The personal task-board delivery sealed before the failure-checkpoint change.
  Object.freeze({
    worker: 'c4121c1afeb5bc3f49cd0f901eab1ebeef11bca7835b24bdef57052a3b610802',
    executor: 'cabd87591d5f5f13c85cada770ae8a78457dbaf359bd2da3cfb6218f6bfa9e01',
  }),
  // The last settled Workbench delivery before improving autonomous recovery.
  Object.freeze({
    worker: 'da14867795cc15d127e20d6de3ce3a476e2355362ef3bf1a2a0562672693dd51',
    executor: '79173f658b011f95b629cb2d685a4ef00282a5f6a4a0de439f51fc57257fbe04',
  }),
  Object.freeze({
    worker: '063bfe4a8c0d91a8665002d8ef5514a735093b0461bdede75dbe875f3b2de5f5',
    executor: '69f7b1acc161da3af8e918eaaf04ddc746014b8f2942360dbd1c3a13eb68fcee',
  }),
  Object.freeze({
    worker: 'd199e6778a55e587a8680a1d3d2966e2d1448ad4a0338bdfd5a44481b03217bf',
    executor: 'fac286b7a0b42b15ce2fdd347ba69eaaa47c76819d6d6e153dae94fa07a81d8c',
  }),
  // The same baseline with the Git archive's LF line endings.
  Object.freeze({
    worker: 'e8a121353adda954ed8b903faeb393b846c050288adc4af880670494ac47e016',
    executor: '8d82d68c749d89eeb45627987fa485a0a9fc0c7aba634e4f5f3d6d64f26ebba5',
  }),
  // The ten-minute checklist request baseline in CRLF and LF checkouts.
  Object.freeze({
    worker: 'c61f30175a862490193671a4d5f540f19fc0faf2788cb496067353ae3c2f3655',
    executor: '2b418275d6324abdb4417b3fbb077da06d82e0d258a24940624c8aa8788ea2d1',
  }),
  Object.freeze({
    worker: '5f72988207cc84224e358be31c29f5863d62c9fc4d4d286175ae4057dc47d85f',
    executor: '758928102811caa2747d8f57881a58e29091be855abdc1fc9eb443a405823e77',
  }),
  // The checklist timeout recovery baseline in CRLF and LF checkouts.
  Object.freeze({
    worker: 'a26a2a8b4ac728a9ef023ad9dfd580555c44ba712990d338d773a91b7f730559',
    executor: 'fc8ded98a9312cdb6817b3eb6c57b4983b44893edb871f840b20d3824e59c1bf',
  }),
  Object.freeze({
    worker: 'ceb946163d08434535cc9a0698df81ac6f98858ea4aa03f88f08795c93ad16ef',
    executor: '38101bf7eaea24136a406c0f1b15caea576708a3560859e0bee736f8d81349db',
  }),
  // The same-plan development retry baseline in CRLF and LF checkouts.
  Object.freeze({
    worker: 'ebf66f17d685799806f668695713881b2f114847a83eb0dd218ea783d53da8cb',
    executor: '773afb852e3632083f435b04b25a93d724c15deedd2044329bb718fa1b3edf6a',
  }),
  Object.freeze({
    worker: '10b50f7e48133a4f880a7f46aa5d79a7f9f5046009f6f42d45c41f615514d1c2',
    executor: 'c878a07cab0dd7fbd4e8f2a0344662361aa1edaa9a05cbcb23e6699b333fdd81',
  }),
  // The completed coding provider response baseline in CRLF and LF checkouts.
  Object.freeze({
    worker: 'e8d34b15eabc719acc74c6edbeb0824a68c427fc15054f7bf3a0e185a712d73d',
    executor: 'd7ff8b6a6613d402de59736b832cb2151c947dec5e8c176ce2f0e6726c02587d',
  }),
  Object.freeze({
    worker: '8e0a921fa89a015c821b709a61a07a204533fa1e88e573532b954c83d1dd9134',
    executor: '71efe14b42d826ad547940b1cf26e5da924944acd074a111b3281407f133626e',
  }),
  // The retained task prefix baseline in CRLF and LF checkouts.
  Object.freeze({
    worker: 'b36c2fe4aa1f55106135460765af40f2bd9bea39dc53820249886d55f90bfa7f',
    executor: '50c3929d0407e5231ecc1e1e2fbf7557a7d85ece0fe2ef6a78d27e369589cd48',
  }),
  Object.freeze({
    worker: '88255be8c8aaa6a13da0c7d4fa5bde4e441cb4019472f3516858c7d04d453492',
    executor: 'cb62c3034fd4aaa716938936e5a1a8b15928bbdaa4d0bfcc8f30e70d8c7d488d',
  }),
  // The state-dependency baseline as deployed, then in fresh CRLF and LF checkouts.
  Object.freeze({
    worker: '8289ff09a31dbaf6245d11c75e05c5dbf4979e0ee8075978e99f24a8f16672ac',
    executor: '0d246d293f27f6a85795ef350591549fe446206861993b2e91afca2372136067',
  }),
  Object.freeze({
    worker: 'f88d7460b96f5862e4d9ec6c5d8427e90aa0e1752e8dcce35a589f7be5665d14',
    executor: '3fd3189a90b3023b20eb77b738f2ed348c1ef73039595e7a432ce203bd69599a',
  }),
  Object.freeze({
    worker: '4e654a8655db4f498ad7e969d124c2f5303206d926e28553fbcbfdcfdddcfd11',
    executor: '562c99017375b54af9c2d81c2968b94ff2c939220368fe675bdd66721df68fb9',
  }),
  // The request-exit diagnosis baseline as deployed, then in fresh CRLF and LF checkouts.
  Object.freeze({
    worker: 'c50de30442e42debbd955b21f1b073e793e1f10f70efbef8af4cf51ea9f9ded8',
    executor: '7d0802e23dafea926ed18b3fa352367fdeb811f1f6d7ae77d03f35417fc92bde',
  }),
  Object.freeze({
    worker: 'e611357bea6b24e1a0926ded12e73176103811e516d8d757c6edb1b6a854c67b',
    executor: '476f74c4a9d79107313631fc3e20d36bcaa7d41f083135ddd3dea55033b1b213',
  }),
  Object.freeze({
    worker: '455071c1022bf52d6a2e84af604e898ea75235e50df0d6ac66e60cafe2673bea',
    executor: '299626b44737cb67e0580f72dd73bd2eaa0e3f3c64c505235d0714d130f9d9b4',
  }),
]);

export function isPreviousWorkerDeliveryPolicy(worker, executor) {
  return previousWorkerDeliveryPolicies.some(policy => policy.worker === worker && policy.executor === executor);
}

export function isPendingWorkerDeliveryPolicy(worker, executor) {
  return previousWorkerDeliveryPolicies.some(policy => policy.allowPendingSettlement === true && policy.worker === worker && policy.executor === executor);
}

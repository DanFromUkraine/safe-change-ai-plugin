export type SafeChange = {
    originalBranch: string;
    featureBranch: string;
    path: string;
    base: string;
    loopStart: string;
    prepareStash: string;
};

export type FinalizedSafeChange = SafeChange & {
    loopEnd: string;
    preMergeHead: string;
    finalHead: string;
    finalizeStash: string;
    finalizedState: string;
};

export type Rework = { path: string; branch: string };

export type SafeChangeState =
    | { phase: "prepared"; change: SafeChange }
    | { phase: "finalized"; change: FinalizedSafeChange };

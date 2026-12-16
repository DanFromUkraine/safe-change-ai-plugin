export type SafeChange = {
    originalBranch: string;
    featureBranch: string;
    path: string;
    base: string;
    loopStart: string;
};

export type FinalizedSafeChange = SafeChange & {
    loopEnd: string;
    preMergeHead: string;
    finalHead: string;
};

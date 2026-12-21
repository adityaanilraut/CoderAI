declare const __CODERAI_CODE_BUILT_IN_CATALOG__: string | undefined;

export const BUILT_IN_MODELS_DEV_JSON: string | undefined =
  typeof __CODERAI_CODE_BUILT_IN_CATALOG__ === 'string'
    ? __CODERAI_CODE_BUILT_IN_CATALOG__
    : undefined;

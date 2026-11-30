export class RunFailure extends Error {
  constructor(code, reason) {
    super(reason);
    this.code = code;
  }
}

export class ModelCallCapacityError extends RunFailure {
  constructor() {
    super('resource_limit', '应用暂未达到可交付条件，已保留需求和运行进展。');
  }
}

"use strict";
var __defProp = Object.defineProperty;
var __getOwnPropDesc = Object.getOwnPropertyDescriptor;
var __getOwnPropNames = Object.getOwnPropertyNames;
var __hasOwnProp = Object.prototype.hasOwnProperty;
var __export = (target, all) => {
  for (var name in all)
    __defProp(target, name, { get: all[name], enumerable: true });
};
var __copyProps = (to, from, except, desc) => {
  if (from && typeof from === "object" || typeof from === "function") {
    for (let key of __getOwnPropNames(from))
      if (!__hasOwnProp.call(to, key) && key !== except)
        __defProp(to, key, { get: () => from[key], enumerable: !(desc = __getOwnPropDesc(from, key)) || desc.enumerable });
  }
  return to;
};
var __toCommonJS = (mod) => __copyProps(__defProp({}, "__esModule", { value: true }), mod);
var loop_guard_exports = {};
__export(loop_guard_exports, {
  SingleLoop: () => SingleLoop
});
module.exports = __toCommonJS(loop_guard_exports);
class SingleLoop {
  // step returns the delay in ms until the next step, or null to end the loop. onIdle runs whenever the loop has ended.
  constructor(step, onIdle, onError = () => {
  }) {
    this.step = step;
    this.onIdle = onIdle;
    this.onError = onError;
    this.timer = null;
    this.running = false;
    this.halting = false;
  }
  get active() {
    return this.running || this.timer !== null;
  }
  kick() {
    this.halting = false;
    if (this.running || this.timer) {
      return;
    }
    this.schedule(0);
  }
  halt() {
    if (this.running) {
      this.halting = true;
      return;
    }
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
      this.onIdle();
    }
  }
  schedule(delay) {
    this.timer = setTimeout(() => {
      this.timer = null;
      void this.run();
    }, delay);
  }
  async run() {
    this.running = true;
    let next = 1e3;
    try {
      next = await this.step();
    } catch (error) {
      this.onError(error);
    }
    this.running = false;
    if (next === null || this.halting) {
      this.halting = false;
      this.onIdle();
    } else {
      this.schedule(next);
    }
  }
}
// Annotate the CommonJS export names for ESM import in node:
0 && (module.exports = {
  SingleLoop
});

export const createFakeDate = (
  OriginalDate: DateConstructor,
  getWallTime: () => number
): DateConstructor => {
  function FakeDate(
    this: unknown,
    year?: any,
    month?: any,
    date?: any,
    hours?: any,
    minutes?: any,
    seconds?: any,
    ms?: any
  ) {
    if (!new.target) {
      return new OriginalDate(Math.floor(getWallTime())).toString()
    }
    let inst: Date
    switch (arguments.length) {
      case 0:
        inst = new OriginalDate(Math.floor(getWallTime()))
        break
      case 1:
        inst = new OriginalDate(year)
        break
      case 2:
        inst = new OriginalDate(year, month)
        break
      case 3:
        inst = new OriginalDate(year, month, date)
        break
      case 4:
        inst = new OriginalDate(year, month, date, hours)
        break
      case 5:
        inst = new OriginalDate(year, month, date, hours, minutes)
        break
      case 6:
        inst = new OriginalDate(year, month, date, hours, minutes, seconds)
        break
      default:
        inst = new OriginalDate(year, month, date, hours, minutes, seconds, ms)
        break
    }
    if (new.target !== FakeDate) {
      Object.setPrototypeOf(inst, new.target.prototype)
    }
    return inst
  }

  Object.defineProperty(FakeDate, "name", { value: "Date", configurable: true })
  FakeDate.prototype = OriginalDate.prototype
  Object.setPrototypeOf(FakeDate, OriginalDate)
  Object.defineProperty(FakeDate, "now", {
    value: () => Math.floor(getWallTime()),
    writable: true,
    enumerable: false,
    configurable: true
  })
  Object.defineProperty(FakeDate, "parse", {
    value: OriginalDate.parse,
    writable: true,
    enumerable: false,
    configurable: true
  })
  Object.defineProperty(FakeDate, "UTC", {
    value: OriginalDate.UTC,
    writable: true,
    enumerable: false,
    configurable: true
  })
  try {
    Object.defineProperty(OriginalDate.prototype, "constructor", {
      value: FakeDate,
      writable: true,
      enumerable: false,
      configurable: true
    })
  } catch {
    // ignore non-configurable constructor
  }

  return FakeDate as unknown as DateConstructor
}

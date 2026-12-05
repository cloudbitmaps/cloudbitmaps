/**
 * The reference model the operation tests hold the codec to: a set of ids kept as an ascending array of distinct
 * integers, with every operation written as plainly as the definition of the operation.
 *
 * A bitmap's answer to `and`, `or`, `xor`, `andNot`, a count, a subset or an equality is a statement about sets, so a
 * `Set` states it with no second bitmap implementation behind it. The model is small enough to read at a glance, and
 * the golden files (`tests/golden/roaring/`) are what tie the bitmap's bytes and reads to CRoaring's recorded output.
 */

/** The ids of `values`, ascending and distinct: the model of the set they name. */
export function modelOf(values: Iterable<number>): number[] {
  return [...new Set(values)].sort((a, b) => a - b);
}

/** The model of `op` applied to the sets `a` and `b`. */
export function modelCombine(
  op: 'and' | 'or' | 'xor' | 'andNot',
  a: Iterable<number>,
  b: Iterable<number>,
): number[] {
  const left = new Set(a);
  const right = new Set(b);
  switch (op) {
    case 'and':
      return modelOf([...left].filter((id) => right.has(id)));
    case 'or':
      return modelOf([...left, ...right]);
    case 'xor':
      return modelOf([...left, ...right].filter((id) => left.has(id) !== right.has(id)));
    case 'andNot':
      return modelOf([...left].filter((id) => !right.has(id)));
  }
}

/** The model of the union of any number of sets. */
export function modelUnion(sets: Iterable<Iterable<number>>): number[] {
  const all = new Set<number>();
  for (const set of sets) for (const id of set) all.add(id);
  return modelOf(all);
}

/** Whether every id of `a` is in `b`. */
export function modelIsSubset(a: Iterable<number>, b: Iterable<number>): boolean {
  const right = new Set(b);
  for (const id of a) if (!right.has(id)) return false;
  return true;
}

/** The answer the model gives for the bitmap method `method` called on `a` with `b`. */
export function modelAnswer(
  method:
    | 'andCardinality'
    | 'orCardinality'
    | 'xorCardinality'
    | 'andNotCardinality'
    | 'intersects'
    | 'isSubset'
    | 'isEqual',
  a: Iterable<number>,
  b: Iterable<number>,
): number | boolean {
  switch (method) {
    case 'andCardinality':
      return modelCombine('and', a, b).length;
    case 'orCardinality':
      return modelCombine('or', a, b).length;
    case 'xorCardinality':
      return modelCombine('xor', a, b).length;
    case 'andNotCardinality':
      return modelCombine('andNot', a, b).length;
    case 'intersects':
      return modelCombine('and', a, b).length > 0;
    case 'isSubset':
      return modelIsSubset(a, b);
    case 'isEqual':
      return modelIsSubset(a, b) && modelIsSubset(b, a);
  }
}

/**
 * A mutable bitmap whose whole implementation is a `Set`: the model a test applies the same calls to as it applies to
 * the bitmap under test, and compares after each. It has the bitmap's methods by name and none of its containers, so a
 * disagreement is always the bitmap's.
 */
export class ModelBitmap {
  private readonly ids: Set<number>;

  constructor(values: Iterable<number> = []) {
    this.ids = new Set(values);
  }

  get size(): number {
    return this.ids.size;
  }

  get isEmpty(): boolean {
    return this.ids.size === 0;
  }

  has(id: number): boolean {
    return this.ids.has(id);
  }

  add(id: number): this {
    this.ids.add(id);
    return this;
  }

  addMany(values: Iterable<number>): this {
    for (const id of values) this.ids.add(id);
    return this;
  }

  remove(id: number): boolean {
    return this.ids.delete(id);
  }

  removeMany(values: Iterable<number>): this {
    for (const id of values) this.ids.delete(id);
    return this;
  }

  clear(): void {
    this.ids.clear();
  }

  /** The smallest id, or `undefined` when empty. */
  minimum(): number | undefined {
    return this.toArray()[0];
  }

  /** The largest id, or `undefined` when empty. */
  maximum(): number | undefined {
    return this.toArray().at(-1);
  }

  andInPlace(other: ModelBitmap): this {
    return this.become(modelCombine('and', this.ids, other.ids));
  }

  orInPlace(other: ModelBitmap): this {
    return this.become(modelCombine('or', this.ids, other.ids));
  }

  xorInPlace(other: ModelBitmap): this {
    return this.become(modelCombine('xor', this.ids, other.ids));
  }

  andNotInPlace(other: ModelBitmap): this {
    return this.become(modelCombine('andNot', this.ids, other.ids));
  }

  toArray(): number[] {
    return modelOf(this.ids);
  }

  toUint32Array(): Uint32Array {
    return Uint32Array.from(this.toArray());
  }

  private become(ids: readonly number[]): this {
    this.ids.clear();
    for (const id of ids) this.ids.add(id);
    return this;
  }
}

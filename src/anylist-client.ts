import { SharedSession } from './shared-session.js';
import { RequestGate, requestCancelled } from './request-gate.js';
import AnyList from 'anylist';
import FormData from 'form-data';
import { randomUUID } from 'node:crypto';

type SnapshotItem = Awaited<ReturnType<AnyList['_getUserData']>>['shoppingListsResponse']['newLists'][number]['items'][number];

let instance: AnyListClient | null = null;

export class AnyListClient {
  private client: AnyList;
  private connected = false;
  private readonly sharedSession: SharedSession;
  private connecting: Promise<void> | null = null;
  private readonly requestGate = new RequestGate();
  private readonly wrapped = new WeakSet<object>();

  private constructor() {
    const email = process.env.ANYLIST_EMAIL;
    const password = process.env.ANYLIST_PASSWORD;
    if (!email || !password) {
      throw new Error('ANYLIST_EMAIL and ANYLIST_PASSWORD environment variables are required');
    }
    this.sharedSession = new SharedSession(email, password);
    this.client = new AnyList({ email, password, credentialsFile: null });
    this.wrapRequests(this.client.authClient);
    this.wrapRequests(this.client.client);
  }

  static getInstance(): AnyListClient {
    if (!instance) {
      instance = new AnyListClient();
    }
    return instance;
  }

  private wrapRequests(transport: AnyList['client']) {
    if (this.wrapped.has(transport)) return;
    this.wrapped.add(transport);
    const post = transport.post.bind(transport);
    transport.post = ((...args: Parameters<typeof post>) => {
      const result = this.requestGate.run(() => this.sharedSession.run(async () => {
        this.sharedSession.load(this.client);
        try { return await this.sharedSession.request(() => post(...args), () => requestCancelled()); }
        finally { this.sharedSession.save(this.client); }
      }));
      // got's authentication path uses post(...).json(); preserve that interface.
      return Object.assign(result, { json: () => result.then(response => JSON.parse(String(response.body))) });
    }) as typeof transport.post;
  }

  private async ensureConnected(): Promise<void> {
    if (this.connected) return;
    if (!this.connecting) {
      this.connecting = this.sharedSession.run(async () => {
        this.sharedSession.load(this.client);
        await this.client.login(false);
        this.sharedSession.save(this.client);
      }).then(() => {
        this.wrapRequests(this.client.client);
        this.connected = true;
      }).finally(() => { this.connecting = null; });
    }
    await this.connecting;
  }

  private async withConnection<T>(fn: () => Promise<T>): Promise<T> {
    // The library refreshes expired authentication itself. Never reconnect and
    // replay arbitrary failures (especially 429 or uncertain mutations).
    await this.ensureConnected();
    return fn();
  }

  async getLists() {
    return this.withConnection(() => this.client.getLists());
  }

  async getCategories(refreshCache = true) {
    return this.withConnection(async () => {
      // Reuse the pinned library's decoded response, authentication and cache.
      // Category record IDs are NOT the match IDs accepted by Item.save().
      const data = await this.client._getUserData(refreshCache);
      if (!data.userCategoriesResponse) {
        throw new Error('Category metadata unavailable from AnyList');
      }
      return data.userCategoriesResponse.categories
        .filter((c) => c.name && c.categoryMatchId)
        .map((c) => ({ id: c.identifier, name: c.name!, categoryMatchId: c.categoryMatchId! }));
    });
  }

  async setItemCategory(listId: string, itemId: string, categoryMatchId: string) {
    // Use the complete decoded item: Item.toJSON() drops fields such as
    // categoryAssignments, prices and store IDs. The library's Item.save()
    // sends updatedValue, which this handler ignores (b4924).
    const data = await this.client._getUserData(false);
    const source = data.shoppingListsResponse.newLists
      .find((list) => list.identifier === listId)?.items
      .find((item) => item.identifier === itemId);
    if (!source) throw new Error('Item unavailable in the refreshed list snapshot');
    const category = data.userCategoriesResponse?.categories
      .find((entry) => entry.categoryMatchId === categoryMatchId);
    if (!category) throw new Error('Category unavailable in the refreshed snapshot');
    const item = this.client.protobuf.ListItem.decode(source.toBuffer());
    item.categoryMatchId = categoryMatchId;
    item.category = category.systemCategory || 'other';
    const operation = new this.client.protobuf.PBListOperation({
      metadata: { operationId: randomUUID(), handlerId: 'set-list-item-category-match-id', userId: this.client.uid },
      listId, listItemId: itemId, listItem: item, originalValue: categoryMatchId,
    });
    const form = new FormData();
    form.append('operations', new this.client.protobuf.PBListOperationList({ operations: [operation] }).toBuffer());
    // Do not automatically replay an uncertain mutation after reconnecting.
    await this.client.client.post('data/shopping-lists/update', { body: form });
    const verified = (await this.getLists()).find((list) => list.identifier === listId)?.getItemById(itemId);
    if (!verified || verified.categoryMatchId !== categoryMatchId) {
      throw new Error('Category write did not persist on a fresh read; refresh the list before retrying');
    }
  }

  async getItemQuantities(listId: string): Promise<Map<string, string | null>> {
    const data = await this.client._getUserData(false);
    const items = data.shoppingListsResponse.newLists.find((list) => list.identifier === listId)?.items ?? [];
    return new Map(items.map((item) => {
      const quantity = item.quantityPb;
      const text = quantity?.rawQuantity
        || [quantity?.amount, quantity?.unit].filter(Boolean).join(' ')
        || item.deprecatedQuantity || null;
      return [item.identifier, text];
    }));
  }

  private newItemOperation(listId: string, input: { name: string; quantity?: string }) {
    const identifier = randomUUID().replace(/-/g, '');
    const quantity = input.quantity || null;
    // The pinned Item._encode() writes the removed quantity field. Encode the
    // current schema directly and keep freeform text intact, without guessing units.
    const item = new this.client.protobuf.ListItem({
      identifier, listId, name: input.name, checked: false,
      categoryMatchId: 'other',
      ...(quantity ? { quantityPb: { rawQuantity: quantity }, deprecatedQuantity: quantity } : {}),
    });
    const operation = new this.client.protobuf.PBListOperation({
      metadata: { operationId: randomUUID(), handlerId: 'add-shopping-list-item', userId: this.client.uid },
      listId, listItemId: identifier, listItem: item,
    });
    return { identifier, operation, quantity };
  }

  private async sendOperations(operations: object[]) {
    if (!operations.length) return;
    // A lost response can follow a successful write. Never replay automatically.
    const form = new FormData();
    form.append('operations', new this.client.protobuf.PBListOperationList({ operations }).toBuffer());
    await this.client.client.post('data/shopping-lists/update', { body: form });
  }

  async addItem(list: Awaited<ReturnType<AnyList['getLists']>>[number], input: { name: string; quantity?: string }) {
    const { identifier, operation, quantity } = this.newItemOperation(list.identifier, input);
    await this.sendOperations([operation]);
    const verified = (await this.getLists()).find((entry) => entry.identifier === list.identifier)?.getItemById(identifier);
    const quantities = await this.getItemQuantities(list.identifier);
    if (!verified || verified.name !== input.name || quantities.get(identifier) !== quantity) {
      throw new Error('Added item or quantity was not confirmed on a fresh read; refresh the list before retrying');
    }
    // Bulk recipes retain this List object across additions. Keep its duplicate
    // lookup current even though getLists() replaced the client's snapshot.
    if (!list.getItemById(identifier)) list.items.push(verified);
    return verified;
  }

  async setItemQuantity(listId: string, itemId: string, quantity: string) {
    return this.writeItemQuantity(listId, itemId, quantity, false);
  }

  async restoreItem(listId: string, itemId: string, quantity?: string) {
    return this.writeItemQuantity(listId, itemId, quantity, true);
  }

  private quantityOperations(listId: string, source: SnapshotItem,
                             oldQuantity: string | null, quantity: string | undefined, restore: boolean) {
    const itemId = source.identifier;
    const expected = quantity === undefined ? oldQuantity : quantity || null;
    const expectedChecked = restore ? false : source.checked;
    const operations: object[] = [];
    if (restore && source.checked) operations.push(new this.client.protobuf.PBListOperation({
      metadata: { operationId: randomUUID(), handlerId: 'set-list-item-checked', userId: this.client.uid },
      listId, listItemId: itemId, listItem: source, updatedValue: 'n',
    }));
    if (quantity !== undefined && expected !== oldQuantity) {
      // The public web client uses the v2 handler and a ListItem quantityPb
      // payload. The legacy handler does not update the current quantity field.
      const item = this.client.protobuf.ListItem.decode(source.toBuffer());
      item.quantityPb = { rawQuantity: quantity };
      item.deprecatedQuantity = quantity;
      operations.push(new this.client.protobuf.PBListOperation({
        metadata: { operationId: randomUUID(), handlerId: 'set-list-item-quantity-v2', userId: this.client.uid },
        listId, listItemId: itemId, listItem: item,
      }));
    }
    return { operations, expected, expectedChecked };
  }

  private async writeItemQuantity(listId: string, itemId: string, quantity: string | undefined, restore: boolean) {
    const data = await this.client._getUserData(false);
    const source = data.shoppingListsResponse.newLists.find(list => list.identifier === listId)
      ?.items.find(item => item.identifier === itemId);
    if (!source) throw new Error('Item unavailable in refreshed snapshot');
    const oldQuantity = (await this.getItemQuantities(listId)).get(itemId) ?? null;
    const { operations, expected, expectedChecked } = this.quantityOperations(listId, source, oldQuantity, quantity, restore);
    await this.sendOperations(operations);
    const verified = (await this.getLists()).find(list => list.identifier === listId)?.getItemById(itemId);
    if (!verified || !!verified.checked !== !!expectedChecked || (await this.getItemQuantities(listId)).get(itemId) !== expected) {
      throw new Error('Item checked state or requested quantity was not confirmed on a fresh read; refresh before retrying');
    }
    return verified;
  }

  matchGrocery(list: AnyList['lists'][number], name: string) {
    const matches = list.items.filter(i => i.name.trim().toLowerCase() === name.trim().toLowerCase());
    const active = matches.filter(i => !i.checked);
    if (active.length > 1) throw new Error(`Ambiguous active item "${name}". Use an item ID with set_item_quantity`);
    // Stable across snapshot ordering. Only one historical row is restored.
    return active[0] ?? matches.sort((a, b) => a.identifier < b.identifier ? -1 : a.identifier > b.identifier ? 1 : 0)[0];
  }

  async addItems(listName: string, items: { item_name: string; quantity?: string }[]) {
    const names = new Set(items.map(i => i.item_name.toLowerCase()));
    if (names.size !== items.length) throw new Error('Combine repeated item names before submitting');
    const lists = (await this.getLists()).filter(l => l.name === listName);
    if (lists.length !== 1) throw new Error(lists.length ? 'Ambiguous list name' : 'List not found');
    const list = lists[0];
    const listId = list.identifier;
    const snapshot = await this.client._getUserData(false);
    const rows = snapshot.shoppingListsResponse.newLists.find(l => l.identifier === listId)?.items;
    const before = await this.getItemQuantities(listId);
    const operations: object[] = [];
    // Resolve the entire batch before sending any changes.
    const targets = items.map(input => {
      const existing = this.matchGrocery(list, input.item_name);
      if (!existing) {
        const added = this.newItemOperation(listId, { name: input.item_name, quantity: input.quantity });
        operations.push(added.operation);
        return { input, id: added.identifier, expected: added.quantity };
      }
      const id = existing.identifier;
      const source = rows?.find(row => row.identifier === id);
      if (!source) throw new Error('Item unavailable in refreshed snapshot');
      const update = this.quantityOperations(listId, source, before.get(id) ?? null, input.quantity, true);
      operations.push(...update.operations);
      return { input, id, expected: update.expected };
    });
    await this.sendOperations(operations);
    const after = operations.length ? (await this.getLists()).find(l => l.identifier === listId) : list;
    const quantities = await this.getItemQuantities(listId);
    const confirmed: typeof items = [];
    const unconfirmed: typeof items = [];
    for (const { input, id, expected } of targets) {
      const row = after?.getItemById(id);
      const ok = row && !row.checked && row.name.trim().toLowerCase() === input.item_name.toLowerCase()
        && quantities.get(id) === expected;
      (ok ? confirmed : unconfirmed).push(input);
    }
    return { confirmed, unconfirmed };
  }

  getListByName(name: string) {
    return this.client.getListByName(name);
  }

  async getRecipes() {
    return this.withConnection(() => this.client.getRecipes());
  }

  async getMealPlanningCalendarEvents() {
    return this.withConnection(() => this.client.getMealPlanningCalendarEvents());
  }

  async createEvent(event: { title?: string; date?: Date | string; recipeId?: string; labelId?: string }) {
    return this.withConnection(() => this.client.createEvent(event));
  }

  get labels() {
    return this.client.mealPlanningCalendarEventLabels ?? [];
  }
}

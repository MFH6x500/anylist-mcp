declare module 'anylist' {
  import { EventEmitter } from 'events';

  interface AnyListOptions {
    email: string;
    password: string;
    credentialsFile?: string | null;
  }

  interface ItemData {
    name: string;
    quantity?: string;
    details?: string;
    checked?: boolean;
  }

  interface UserCategory {
    identifier: string;
    name: string | null;
    categoryMatchId: string | null;
    systemCategory: string | null;
  }

  interface DecodedItem {
    identifier: string;
    categoryMatchId: string;
    category: string;
    checked: boolean;
    quantityPb: { rawQuantity?: string | null; amount?: string | null; unit?: string | null } | null;
    deprecatedQuantity: string | null;
    toBuffer(): Buffer;
  }

  interface UserData {
    shoppingListsResponse: { newLists: { identifier: string; items: DecodedItem[] }[] };
    userCategoriesResponse: { categories: UserCategory[] } | null;
  }

  class Item {
    identifier: string;
    listId: string;
    name: string;
    quantity: string;
    details: string;
    checked: boolean;
    categoryMatchId: string;
    manualSortIndex: number;
    save(isFavorite?: boolean): Promise<void>;
    toJSON(): Record<string, unknown>;
  }

  class List {
    identifier: string;
    name: string;
    items: Item[];
    addItem(item: Item): Promise<Item>;
    addIngredient(ingredient: Ingredient, options: { recipeId: string; recipeName: string; eventId?: string; eventDate?: string }): Promise<void>;
    removeItem(item: Item, isFavorite?: boolean): Promise<void>;
    getItemById(identifier: string): Item | undefined;
    getItemByName(name: string): Item | undefined;
    uncheckAll(): Promise<void>;
  }

  class Ingredient {
    rawIngredient: string;
    name: string;
    quantity: string;
    note: string;
    toJSON(): Record<string, unknown>;
  }

  class Recipe {
    identifier: string;
    name: string;
    note: string;
    sourceName: string;
    sourceUrl: string;
    ingredients: Ingredient[];
    preparationSteps: string[];
    photoIds: string[];
    photoUrls: string[];
    rating: number;
    cookTime: number;
    prepTime: number;
    servings: string;
    nutritionalInfo: string;
    creationTimestamp: string;
    save(): Promise<void>;
    delete(): Promise<void>;
  }

  class MealPlanningCalendarEvent {
    identifier: string;
    date: Date;
    title: string;
    details: string;
    labelId: string;
    label: MealPlanningCalendarEventLabel | null;
    recipeId: string;
    recipe: Recipe | null;
    recipeScaleFactor: number;
    save(): Promise<void>;
    delete(): Promise<void>;
  }

  class MealPlanningCalendarEventLabel {
    identifier: string;
    calendarId: string;
    hexColor: string;
    name: string;
    sortIndex: number;
  }

  class AnyList extends EventEmitter {
    uid: string;
    clientId?: string;
    accessToken?: string;
    refreshToken?: string;
    authClient: AnyList["client"];
    client: { post(path: string, options?: { body: import("form-data") }): Promise<{ body: Buffer | string }> };
    protobuf: {
      ListItem: {
        new (fields: { identifier: string; listId: string; name: string; checked: boolean; categoryMatchId: string; quantityPb?: { rawQuantity: string }; deprecatedQuantity?: string }): DecodedItem;
        decode(buffer: Buffer): DecodedItem;
      };
      PBListOperation: new (fields: { metadata: { operationId: string; handlerId: string; userId: string }; listId: string; listItemId: string; listItem: DecodedItem; updatedValue?: string; originalValue?: string }) => object;
      PBListOperationList: new (fields: { operations: object[] }) => { toBuffer(): Buffer };
    };
    lists: List[];
    recipes: Recipe[];
    mealPlanningCalendarEvents: MealPlanningCalendarEvent[];
    mealPlanningCalendarEventLabels: MealPlanningCalendarEventLabel[];

    constructor(options: AnyListOptions);
    login(connectWebSocket?: boolean): Promise<void>;
    teardown(): void;

    getLists(refreshCache?: boolean): Promise<List[]>;
    // The pinned library decodes categories but does not expose a public reader.
    _getUserData(refreshCache?: boolean): Promise<UserData>;
    getListById(identifier: string): List | undefined;
    getListByName(name: string): List | undefined;

    getRecipes(refreshCache?: boolean): Promise<Recipe[]>;
    createRecipe(recipe: Partial<Recipe>): Promise<Recipe>;

    getMealPlanningCalendarEvents(refreshCache?: boolean): Promise<MealPlanningCalendarEvent[]>;
    createEvent(event: { title?: string; date?: Date | string; recipeId?: string; labelId?: string }): Promise<MealPlanningCalendarEvent>;

    createItem(item: ItemData): Item;
    getRecentItemsByListId(listId: string): Item[];
  }

  export = AnyList;
}

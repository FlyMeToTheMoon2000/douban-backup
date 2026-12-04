import { consola } from 'consola';
import dayjs from 'dayjs';
import dotenv from 'dotenv';
import { Client, type DatabaseObjectResponse } from '@notionhq/client';
import { type CreatePageParameters } from '@notionhq/client/build/src/api-endpoints';
import scrapyDouban from './handle-douban';
import { getDataSourceId, sleep, buildPropertyValue } from './utils';
import { EMOJI } from './const';
import DB_PROPERTIES from '../cols.json';
import {
  ItemCategory,
  NotionPropTypesEnum,
  type NotionColPropTypes,
  type FeedItem,
  type NotionUrlPropType,
  type DB_PROPERTIES_KEYS,
  type FailedItem,
} from './types';

// https://github.com/makenotion/notion-sdk-js/issues/280#issuecomment-1178523498
type EmojiRequest = Extract<CreatePageParameters['icon'], { type?: 'emoji'; }>['emoji'];

dotenv.config();

function normalizeNotionToken(value: string | undefined): string | undefined {
  let token = value?.trim();
  for (let i = 0; i < 2 && token; i++) {
    token = token
      .replace(/^NOTION_TOKEN\s*=\s*/i, '')
      .trim()
      .replace(/^(['"])(.*)\1$/, '$2')
      .trim()
      .replace(/^Bearer\s+/i, '')
      .trim();
  }
  return token || undefined;
}

const rawNotionToken = process.env.NOTION_TOKEN;
const notionToken = normalizeNotionToken(rawNotionToken);
const notionClient = notionToken ? new Client({
  auth: notionToken,
  notionVersion: '2025-09-03',
}) : undefined;

function getNotionClient(): Client {
  if (!rawNotionToken?.trim()) {
    throw new Error(
      'NOTION_TOKEN is not configured. Add it as an Actions repository secret.'
    );
  }
  if (!notionToken || !/^(ntn_|secret_)\S+$/.test(notionToken)) {
    throw new Error(
      'NOTION_TOKEN is invalid. Use the Notion Integration Secret, which usually starts with ntn_ or secret_.'
    );
  }
  return notionClient!;
}

const notionPropertyTypes: Partial<Record<string, NotionPropTypesEnum>> = {
  title: NotionPropTypesEnum.TITLE,
  rich_text: NotionPropTypesEnum.RICH_TEXT,
  files: NotionPropTypesEnum.FILES,
  date: NotionPropTypesEnum.DATE,
  multi_select: NotionPropTypesEnum.MULTI_SELECT,
  number: NotionPropTypesEnum.NUMBER,
  url: NotionPropTypesEnum.URL,
};

/**
 * Asynchronously handles the Notion feeds by grouping them by category and then
 * syncing the categorized feeds to the Notion database as one category corresponding
 * to one Notion database.
 *
 * @param {FeedItem[]} feeds - The array of feed items to be handled
 * @return {Promise<void>} A promise that resolves when all feeds are synced to
 * the Notion database
 */
export default async function handleNotion(feeds: FeedItem[]): Promise<void> {
  getNotionClient();
  const groupByCategory: Partial<Record<ItemCategory, FeedItem[]>> = feeds.reduce(
    (acc, feed) => {
      if (!acc[feed.category]) {
        acc[feed.category] = [];
      }
      acc[feed.category]!.push(feed);
      return acc;
    },
    {} as Partial<Record<ItemCategory, FeedItem[]>>,
  );

  const AllFailedItems: FailedItem[] = [];

  for (const category in groupByCategory) {
    try {
      const categorizedFeeds = groupByCategory[category as ItemCategory] as FeedItem[];
      const failed = await syncNotionDB(categorizedFeeds, category as ItemCategory);
      if (failed) {
        AllFailedItems.push(...failed);
      }
    } catch (error) {
      consola.error(`Failed to handle ${category} feeds. `, error);
      process.exit(1);
    }
  }

  if (AllFailedItems.length) {
    consola.warn('Failed to handle the following feeds to insert into Notion:');
    for (const item of AllFailedItems) {
      consola.warn(`${item.title}: ${item.link}`);
    }
    process.exit(1);
  }
}

/**
 * Asynchronously synchronizes the Notion database with categorized feeds.
 *
 * @param {FeedItem[]} categorizedFeeds - the array of categorized feed items
 * @param {ItemCategory} category - the category of the feed items
 * @return {Promise<FailedItem[] | undefined>} an array of failed items or undefined
 */
async function syncNotionDB(categorizedFeeds: FeedItem[], category: ItemCategory): Promise<FailedItem[] | undefined> {
  if (categorizedFeeds.length === 0) {
    consola.info(`No new ${category} feeds.`);
    return;
  }

  const dataSourceId = getDataSourceId(category);
  if (!dataSourceId) {
    consola.warn(`No notion data source id for ${category}`);
    return;
  }

  consola.start(`Handling ${category} feeds...`);
  consola.info(`Using Notion data source ID: ${dataSourceId}`);

  // after @notionhq sdk upgraded to v5.0.0, use dataSource instead of database
  const queryItems = await getNotionClient().dataSources.query({
    data_source_id: dataSourceId,
    filter: {
      or: categorizedFeeds.map((item) => ({
        property: DB_PROPERTIES.ITEM_LINK,
        url: {
          equals: item.link,
        },
      })),
    },
  }).catch((error) => {
    consola.error(`Failed to query ${category} database to check already inserted items. `, error);
    process.exit(1);
  });

  const activePages = queryItems.results.filter((item) => {
    return !('archived' in item && item.archived)
      && !('in_trash' in item && item.in_trash);
  });

  const dataSource = await getNotionClient().dataSources.retrieve({ data_source_id: dataSourceId });
  consola.info(`Notion data source parent: ${JSON.stringify(dataSource.parent)}`);
  consola.info(`Notion columns: ${Object.keys(dataSource.properties).join(', ')}`);
  const titleColumn = Object.keys(dataSource.properties).find(
    (column) => dataSource.properties[column].type === NotionPropTypesEnum.TITLE
  );
  const feedLinks = new Set(categorizedFeeds.map((item) => item.link));
  const alreadyInsertedItems = new Set<string>();
  const existingPageUrls: string[] = [];

  for (const page of activePages) {
    if (!('properties' in page)) {
      continue;
    }
    const itemLink = (page.properties[DB_PROPERTIES.ITEM_LINK] as NotionUrlPropType | undefined)?.url;
    if (!itemLink || !feedLinks.has(itemLink)) {
      continue;
    }

    const feed = categorizedFeeds.find((item) => item.link === itemLink);
    const titleProperty = titleColumn
      ? page.properties[titleColumn] as { title?: { plain_text?: string }[] }
      : undefined;
    const existingTitle = titleProperty?.title
      ?.map((item) => item.plain_text || '')
      .join('') || '';
    consola.info(`Matched page ${page.id}: title="${existingTitle}", item="${itemLink}"`);
    const titleIsMissing = !existingTitle.trim()
      || /^(新页面|无标题|untitled|new page)$/i.test(existingTitle.trim());

    if (feed && titleIsMissing) {
      await getNotionClient().pages.update({
        page_id: page.id,
        in_trash: true,
      });
      consola.warn(`Removed invalid Notion page without a valid title: ${page.id}`);
      continue;
    }

    alreadyInsertedItems.add(itemLink);
    if ('url' in page && typeof page.url === 'string') {
      existingPageUrls.push(page.url);
    }
  }

  if (existingPageUrls.length) {
    consola.info(`Matched existing Notion pages: ${existingPageUrls.join(', ')}`);
  }

  const newFeeds = categorizedFeeds.filter((item) => {
    return !alreadyInsertedItems.has(item.link);
  });

  consola.info(`There are total ${newFeeds.length} new ${category} item(s) need to insert.`);

  const failedItems: FailedItem[] = [];

  for (const newFeedItem of newFeeds) {
    try {
      const itemData = await scrapyDouban(newFeedItem.link, category);
      itemData[DB_PROPERTIES.ITEM_LINK] = newFeedItem.link;
      itemData[DB_PROPERTIES.RATING] = newFeedItem.rating;
      itemData[DB_PROPERTIES.RATING_DATE] = dayjs(newFeedItem.time).format('YYYY-MM-DD');
      itemData[DB_PROPERTIES.COMMENTS] = newFeedItem.comment;
      const successful = await addItemToNotion(itemData, category);
      if (!successful) {
        failedItems.push({
          link: newFeedItem.link,
          title: itemData.title as string,
        });
      }
      await sleep(1000);

    } catch (error) {
      consola.error(error);
      continue;
    }
  }

  if (failedItems.length) {
    consola.error(`Failed to insert ${failedItems.length} items into ${category} Notion database.`);
  }
  consola.success(`${category} feeds done.`);
  consola.log('====================');
  return failedItems;
}

/**
 * Insert an item to Notion database.
 *
 * @param {object} itemData - The data of the item to be added to the Notion database.
 * @param {ItemCategory} category - The category of the item.
 * @return {boolean} Indicates whether the item was successfully added to the database.
 */
async function addItemToNotion(itemData: {
    [key: string]: string | string[] | number | null | undefined;
}, category: ItemCategory): Promise<boolean> {
  consola.start(
    'Going to insert ',
    itemData[DB_PROPERTIES.RATING_DATE],
    itemData[DB_PROPERTIES.NAME]
  );
  try {
    const dataSourceId = getDataSourceId(category);
    if (!dataSourceId) {
      throw new Error('No data source id found for category: ' + category);
    }

    const db = await getNotionClient().dataSources.retrieve({ data_source_id: dataSourceId });
    const columns = db.properties as Record<string, { type: string }>;
    const properties: Record<string, any> = {};
    const keys = Object.keys(DB_PROPERTIES) as DB_PROPERTIES_KEYS[];
    keys.shift(); // remove fist one NAME
    keys.forEach((key) => {
      const column = DB_PROPERTIES[key];
      const type = notionPropertyTypes[columns[column]?.type];
      if (itemData[column] && type) {
        properties[DB_PROPERTIES[key]] = buildPropertyValue(
          itemData[column],
          type
        );
      }
    });

    const titleColumn = Object.keys(columns).find(
      (column) => columns[column].type === NotionPropTypesEnum.TITLE
    );
    if (titleColumn && !properties[titleColumn]) {
      properties[titleColumn] = buildPropertyValue(
        itemData[DB_PROPERTIES.NAME],
        NotionPropTypesEnum.TITLE
      );
    }

    const postData: CreatePageParameters = {
      parent: {
        type: "data_source_id",
        data_source_id: dataSourceId,
      },
      icon: {
        type: 'emoji',
        emoji: EMOJI[category] as EmojiRequest,
      },
      // fill in properties by the format: https://developers.notion.com/reference/page#page-property-value
      properties,
    };

    const cover = (properties[DB_PROPERTIES.POSTER] || properties[DB_PROPERTIES.COVER]) as
      NotionColPropTypes | undefined;
    if (cover?.type === NotionPropTypesEnum.FILES && cover.files.length) {
      // use poster for the page cover
      postData.cover = {
        type: 'external',
        external: {
          url: cover.files[0].external.url,
        },
      };
    }

    const response = await getNotionClient().pages.create(postData);
    if (response && response.id) {
      consola.success(
        itemData[DB_PROPERTIES.NAME] +
          `[${itemData[DB_PROPERTIES.ITEM_LINK]}]` +
          ` page inserted into Notion database: ${response.url || response.id}`
      );
    }
    return true;
  } catch (error) {
    consola.error(
      'Failed to create ' +
        itemData[DB_PROPERTIES.NAME] +
        `(${itemData[DB_PROPERTIES.ITEM_LINK]})` +
        ' with error: ',
      error
    );
    return false;
  }
}

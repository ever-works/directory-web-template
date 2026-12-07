import * as fs from 'node:fs/promises';
import type { Stats } from 'node:fs';
import * as path from 'node:path';
import * as yaml from 'yaml';
import { ItemData, CreateItemRequest, UpdateItemRequest, ReviewRequest } from '@/lib/types/item';
import type { ItemExportData } from '@/lib/types/item-import-export';
import { getLocationIndexService } from './location/location-index.service';
import { isContentGitRemoteDisabled } from './content-git-offline';
import { siteGitAuthCallbacks } from '@/lib/git/site-git-token';
import { stageWorkTreeChanges } from '@/lib/git/stage-work-tree-changes';

// Helper function to format date in the expected format for YAML files
function formatDateForYaml(date: Date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  
  return `${year}-${month}-${day} ${hours}:${minutes}`;
}

/**
 * Thrown by `createItem` when the item's id or slug is taken, whether its read found the item or
 * another request (an import, an admin create) wrote `data/<slug>/<slug>.yml` after that read.
 * POST /api/admin/items and POST /api/client/items answer it with 409.
 */
export class DuplicateItemError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'DuplicateItemError';
  }
}

export interface ItemGitServiceConfig {
  owner: string;
  repo: string;
  token: string;
  branch: string;
  dataDir: string;
  itemsDir: string;
}

export interface ICommitter {
  name: string;
  email: string;
}

export class ItemGitService {
  private config: ItemGitServiceConfig;
  private pendingChanges: ItemData[] | null = null;
  private syncInProgress = false;

  constructor(config: ItemGitServiceConfig) {
    this.config = config;
  }

  async initialize(): Promise<void> {
    // Ensure data directory exists
    await fs.mkdir(this.config.dataDir, { recursive: true });
    await fs.mkdir(path.join(this.config.dataDir, this.config.itemsDir), { recursive: true });
    
    // Sync with remote repository
    await this.syncWithRemote();
  }

  private async syncWithRemote(): Promise<void> {
    if (isContentGitRemoteDisabled()) {
      console.log('⏭️  Skipping content git remote sync (CI / CONTENT_GIT_OFFLINE)');
      return;
    }
    try {
      const exists = await this.directoryExists(path.join(this.config.dataDir, '.git'));
      
      if (exists) {
        // Pull latest changes
        await this.pull();
      } else {
        // Clone repository
        await this.clone();
      }
    } catch (error) {
      console.error('❌ Git sync failed:', error);
      // Continue with local data if sync fails
    }
  }

  private async clone(): Promise<void> {
    const url = this.getRepositoryUrl();
    const auth = this.getAuth();

    const git = (await import('isomorphic-git')).default;
    const http = (await import('isomorphic-git/http/node')).default;

    await git.clone({
      ...auth,
      fs,
      http,
      dir: this.config.dataDir,
      url,
      singleBranch: true,
    });
  }

  private async pull(): Promise<void> {
    try {
      const auth = this.getAuth();
      const committer = this.getCommitter();

      const git = (await import('isomorphic-git')).default;
      const http = (await import('isomorphic-git/http/node')).default;

      await git.pull({
        ...auth,
        fs,
        http,
        dir: this.config.dataDir,
        author: committer,
        singleBranch: true,
      });
    } catch (error) {
      console.error('❌ Git pull failed:', error);
      throw error;
    }
  }

  private async directoryExists(dir: string): Promise<boolean> {
    try {
      const stat = await fs.stat(dir);
      return stat.isDirectory();
    } catch {
      return false;
    }
  }

  /**
   * Stats one entry of the data folder for readItems and readItemsRaw. An entry it cannot stat
   * answers null, so the read skips it and still returns the other items, instead of one entry
   * making the whole read answer no items (T-2873). ENOENT is a normal skip: a hard delete removed
   * the folder after the listing, or the entry is a link to nothing.
   */
  private async statDataEntry(entryPath: string): Promise<Stats | null> {
    try {
      return await fs.stat(entryPath);
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') {
        console.warn(`⚠️ Skipping ${entryPath}: it is gone or links to nothing`);
      } else {
        console.warn(`⚠️ Could not read item entry ${entryPath}:`, error);
      }
      return null;
    }
  }

  async readItems(includeDeleted: boolean = false): Promise<ItemData[]> {
    try {
      const dataDir = path.join(this.config.dataDir, 'data');

      // Check if data directory exists before trying to read it
      try {
        await fs.access(dataDir);
      } catch {
        console.warn('📁 Data directory does not exist:', dataDir);
        return [];
      }

      const itemDirs = await fs.readdir(dataDir);

      const items: ItemData[] = [];

      for (const itemDir of itemDirs) {
        const itemDirPath = path.join(dataDir, itemDir);
        const itemDirStat = await this.statDataEntry(itemDirPath);

        if (itemDirStat?.isDirectory()) {
          const itemFile = path.join(itemDirPath, `${itemDir}.yml`);

          try {
            const content = await fs.readFile(itemFile, 'utf-8');
            const item = yaml.parse(content) as any;

            // Ensure required fields have defaults
            const normalizedItem: ItemData = {
              id: itemDir, // Use directory name as ID
              name: item.name || '',
              slug: itemDir, // Use directory name as slug
              description: item.description || '',
              source_url: item.source_url || '',
              category: Array.isArray(item.category) ? item.category : [item.category].filter(Boolean),
              tags: Array.isArray(item.tags) ? item.tags : [],
              featured: item.featured || false,
              icon_url: item.icon_url,
              updated_at: item.updated_at || formatDateForYaml(),
              status: item.status || 'approved', // Read status from YAML or default to approved
              submitted_by: item.submitted_by,
              submitted_at: item.submitted_at || item.updated_at || formatDateForYaml(),
              reviewed_by: item.reviewed_by || 'admin',
              reviewed_at: item.reviewed_at || item.updated_at || formatDateForYaml(),
              review_notes: item.review_notes,
              deleted_at: item.deleted_at, // Include soft delete timestamp
              price: item.price, // Spec 064: kept so an admin write does not drop it
              relations: item.relations, // Spec 070: kept so an admin write does not drop it
              // Parse location data if present
              location: item.location ? {
                address: item.location.address,
                city: item.location.city,
                state: item.location.state,
                country: item.location.country,
                postal_code: item.location.postal_code,
                latitude: item.location.latitude,
                longitude: item.location.longitude,
                service_area: item.location.service_area,
                is_remote: item.location.is_remote ?? false,
                geocoded_by: item.location.geocoded_by,
              } : undefined,
            };

            // Filter out deleted items unless includeDeleted is true
            if (!includeDeleted && normalizedItem.deleted_at) {
              continue;
            }

            items.push(normalizedItem);
          } catch (fileError) {
            console.warn(`⚠️ Could not read item file ${itemFile}:`, fileError);
            // Continue with other items
          }
        }
      }

      console.log(`📦 Loaded ${items.length} items from .content/data`);
      return items;
    } catch (error) {
      console.error('❌ Error reading items:', error);
      return [];
    }
  }

  // Read only the specified item slugs to avoid full directory scans
  async readItemsBySlugs(slugs: string[], includeDeleted: boolean = false): Promise<ItemData[]> {
    if (!slugs.length) return [];

    const uniqueSlugs = Array.from(new Set(slugs)).filter((slug) => /^[a-z0-9-]+$/.test(slug));
    const dataDir = path.join(this.config.dataDir, 'data');
    const results: ItemData[] = [];

    // Check data directory exists
    try {
      await fs.access(dataDir);
    } catch {
      console.warn('📁 Data directory does not exist:', dataDir);
      return [];
    }

    for (const slug of uniqueSlugs) {
      const itemDir = path.join(dataDir, slug);
      const itemFile = path.join(itemDir, `${slug}.yml`);

      try {
        const stat = await fs.stat(itemDir);
        if (!stat.isDirectory()) continue;

        const content = await fs.readFile(itemFile, 'utf-8');
        const item = yaml.parse(content) as any;

        const normalized: ItemData = {
          id: slug,
          name: item.name || '',
          slug,
          description: item.description || '',
          source_url: item.source_url || '',
          category: Array.isArray(item.category) ? item.category : [item.category].filter(Boolean),
          tags: Array.isArray(item.tags) ? item.tags : [],
          featured: item.featured || false,
          icon_url: item.icon_url,
          updated_at: item.updated_at || formatDateForYaml(),
          status: item.status || 'approved',
          submitted_by: item.submitted_by,
          submitted_at: item.submitted_at || item.updated_at || formatDateForYaml(),
          reviewed_by: item.reviewed_by || 'admin',
          reviewed_at: item.reviewed_at || item.updated_at || formatDateForYaml(),
          review_notes: item.review_notes,
          deleted_at: item.deleted_at,
          price: item.price, // Spec 064: kept so an admin write does not drop it
          relations: item.relations, // Spec 070: kept so an admin write does not drop it
          collections: Array.isArray(item.collections) ? item.collections : (item.collections ? [item.collections] : []),
          // Parse location data if present
          location: item.location ? {
            address: item.location.address,
            city: item.location.city,
            state: item.location.state,
            country: item.location.country,
            postal_code: item.location.postal_code,
            latitude: item.location.latitude,
            longitude: item.location.longitude,
            service_area: item.location.service_area,
            is_remote: item.location.is_remote ?? false,
            geocoded_by: item.location.geocoded_by,
          } : undefined,
        };

        if (includeDeleted || !normalized.deleted_at) {
          results.push(normalized);
        }
      } catch (error) {
        // Skip missing or unreadable items, but log for visibility
        const message = (error as any)?.message ?? String(error);
        const safeSlug = String(slug);
        const safeMessage = String(message);
        console.warn(`⚠️ Unable to read item '${safeSlug}': ${safeMessage}`);
      }
    }

    return results;
  }

  /**
   * Read all items preserving ALL YAML fields (brand, brand_logo_url, images, markdown).
   * Used for export to avoid discarding extra fields.
   */
  async readItemsRaw(includeDeleted: boolean = false): Promise<ItemExportData[]> {
    try {
      const dataDir = path.join(this.config.dataDir, 'data');

      try {
        await fs.access(dataDir);
      } catch {
        console.warn('📁 Data directory does not exist:', dataDir);
        return [];
      }

      const itemDirs = await fs.readdir(dataDir);
      let items: ItemExportData[] = [];

      for (const itemDir of itemDirs) {
        const itemDirPath = path.join(dataDir, itemDir);
        const itemDirStat = await this.statDataEntry(itemDirPath);

        if (itemDirStat?.isDirectory()) {
          const itemFile = path.join(itemDirPath, `${itemDir}.yml`);

          try {
            const content = await fs.readFile(itemFile, 'utf-8');
            const item = yaml.parse(content) as any;

            const normalizedItem: ItemExportData = {
              id: itemDir,
              name: item.name || '',
              slug: itemDir,
              description: item.description || '',
              source_url: item.source_url || '',
              category: Array.isArray(item.category) ? item.category : [item.category].filter(Boolean),
              tags: Array.isArray(item.tags) ? item.tags : [],
              collections: Array.isArray(item.collections) ? item.collections : (item.collections ? [item.collections] : []),
              featured: item.featured || false,
              icon_url: item.icon_url,
              updated_at: item.updated_at || formatDateForYaml(),
              status: item.status || 'approved',
              submitted_by: item.submitted_by,
              submitted_at: item.submitted_at || item.updated_at || formatDateForYaml(),
              reviewed_by: item.reviewed_by || 'admin',
              reviewed_at: item.reviewed_at || item.updated_at || formatDateForYaml(),
              review_notes: item.review_notes,
              deleted_at: item.deleted_at,
              price: item.price,
              relations: item.relations, // Spec 070: kept so an admin write does not drop it
              location: item.location ? {
                address: item.location.address,
                city: item.location.city,
                state: item.location.state,
                country: item.location.country,
                postal_code: item.location.postal_code,
                latitude: item.location.latitude,
                longitude: item.location.longitude,
                service_area: item.location.service_area,
                is_remote: item.location.is_remote ?? false,
                geocoded_by: item.location.geocoded_by,
              } : undefined,
              // Extra YAML fields not in ItemData
              brand: item.brand,
              brand_logo_url: item.brand_logo_url,
              images: Array.isArray(item.images) ? item.images : (item.images ? [item.images] : undefined),
              markdown: item.markdown,
            };

            if (!includeDeleted && normalizedItem.deleted_at) {
              continue;
            }

            items.push(normalizedItem);
          } catch (fileError) {
            console.warn(`⚠️ Could not read item file ${itemFile}:`, fileError);
          }
        }
      }

      return items;
    } catch (error) {
      console.error('❌ Error reading raw items:', error);
      return [];
    }
  }

  /**
   * Create an item file without committing to git.
   * Used for batch import (write many files, then commit once).
   * Never replaces an existing item file: when `data/<slug>/<slug>.yml` already exists (for example an
   * overlapping import or submission took the slug after the caller's duplicate check), it throws an
   * error whose `code` is 'EEXIST' and leaves that file alone.
   */
  async createItemWithoutCommit(data: CreateItemRequest & { brand?: string; brand_logo_url?: string; images?: string[]; markdown?: string }): Promise<ItemData> {
    const newItem: ItemData = {
      id: data.id,
      name: data.name,
      slug: data.slug,
      description: data.description,
      source_url: data.source_url,
      category: data.category,
      tags: data.tags,
      collections: data.collections || [],
      featured: data.featured || false,
      icon_url: data.icon_url,
      updated_at: formatDateForYaml(),
      status: data.status || 'draft',
      submitted_by: data.submitted_by || 'anonymous',
      submitted_at: formatDateForYaml(),
      location: data.location,
    };

    // Attach extra fields for writeItemFile
    const extendedItem = newItem as ItemData & { brand?: string; brand_logo_url?: string; images?: string[]; markdown?: string };
    if (data.brand) extendedItem.brand = data.brand;
    if (data.brand_logo_url) extendedItem.brand_logo_url = data.brand_logo_url;
    if (data.images?.length) extendedItem.images = data.images;
    if (data.markdown) extendedItem.markdown = data.markdown;

    await this.writeItemFile(extendedItem, { createOnly: true });
    return newItem;
  }

  private async writeItemFile(item: ItemData, options: { createOnly?: boolean } = {}): Promise<void> {
    try {
      const dataDir = path.join(this.config.dataDir, 'data');
      const itemDir = path.join(dataDir, item.slug);
      const itemFile = path.join(itemDir, `${item.slug}.yml`);

      // Ensure item directory exists
      await fs.mkdir(itemDir, { recursive: true });

      // Prepare item data for writing (include status for admin management)
      const itemData: Record<string, unknown> = {
        name: item.name,
        description: item.description,
        source_url: item.source_url,
        category: item.category,
        tags: item.tags,
        collections: item.collections || [],
        featured: item.featured,
        icon_url: item.icon_url,
        updated_at: item.updated_at,
        status: item.status, // Include status for admin management
        submitted_by: item.submitted_by,
        submitted_at: item.submitted_at,
        reviewed_by: item.reviewed_by,
        reviewed_at: item.reviewed_at,
        review_notes: item.review_notes,
      };

      // Include deleted_at for soft delete (only if set)
      if (item.deleted_at) {
        itemData.deleted_at = item.deleted_at;
      }

      // Include location data if present
      if (item.location) {
        itemData.location = item.location;
      }

      // Spec 064: an item's price (display text) survives every admin write
      if (item.price !== undefined && item.price !== null && item.price !== '') {
        itemData.price = item.price;
      }

      // Spec 070: an item's relations survive every admin write, as written in the data repository
      // (a value the site cannot read is kept too); only a missing value or an empty list gets no key.
      const hasRelations = item.relations !== undefined && item.relations !== null;
      const isEmptyList = Array.isArray(item.relations) && item.relations.length === 0;
      if (hasRelations && !isEmptyList) {
        itemData.relations = item.relations;
      }

      // Include extra YAML fields (brand, brand_logo_url, images, markdown)
      const extItem = item as ItemData & { brand?: string; brand_logo_url?: string; images?: string[]; markdown?: string };
      if (extItem.brand) itemData.brand = extItem.brand;
      if (extItem.brand_logo_url) itemData.brand_logo_url = extItem.brand_logo_url;
      if (extItem.images?.length) itemData.images = extItem.images;
      if (extItem.markdown) itemData.markdown = extItem.markdown;

      // Write item data ('wx' for a create: fail with EEXIST instead of replacing another item's file)
      const content = yaml.stringify(itemData);
      await fs.writeFile(itemFile, content, { encoding: 'utf-8', flag: options.createOnly ? 'wx' : 'w' });
    } catch (error) {
      // EEXIST from the exclusive create is an expected skip (another import or submission took the slug)
      if ((error as NodeJS.ErrnoException)?.code !== 'EEXIST') {
        console.error('❌ Error writing item file:', error);
      }
      throw error;
    }
  }

  async writeItem(item: ItemData, options: { createOnly?: boolean } = {}): Promise<void> {
    await this.writeItemFile(item, options);
    await this.commitAndPush(`Update item: ${item.name}`);
  }

  private async commitAndPush(message: string): Promise<void> {
    try {
      const git = (await import('isomorphic-git')).default;
      const http = (await import('isomorphic-git/http/node')).default;

      // Stage all changes, deleted files included (git.add on '.' left a deleted item in the commit)
      await stageWorkTreeChanges({ fs, dir: this.config.dataDir });

      // Commit changes
      const committer = this.getCommitter();
      await git.commit({
        fs,
        dir: this.config.dataDir,
        message: `${message} - ${new Date().toISOString()}`,
        author: committer,
        committer: committer,
      });

      // Push to GitHub — skipped when there is no reachable remote (CI/e2e).
      // The local commit above is enough for reads; runtime (no CI) still pushes.
      if (isContentGitRemoteDisabled()) {
        console.log('⏭️  Skipping git push (CI / CONTENT_GIT_OFFLINE) — committed locally only');
        return;
      }
      const auth = this.getAuth();
      await git.push({
        ...auth,
        fs,
        http,
        dir: this.config.dataDir,
      });

      console.log('✅ Items committed and pushed to GitHub successfully');
    } catch (gitError) {
      console.error('⚠️ Git operations failed, but local file was saved:', gitError);
      // Store pending changes for later sync
      this.pendingChanges = await this.readItems();
      // Try to sync in background
      this.scheduleBackgroundSync();
      // Don't throw error - local file was saved successfully
    }
  }

  /** Syncs the item's location index row: indexed when approved, not deleted and located, removed otherwise. */
  private indexLocationAsync(item: ItemData): void {
    const indexService = getLocationIndexService();
    if (!indexService.isEnabled()) return;
    indexService.indexItem(item).catch((err) => {
      console.error(`⚠️ Failed to index location for ${item.slug}:`, err);
    });
  }

  private removeLocationIndexAsync(slug: string): void {
    const indexService = getLocationIndexService();
    if (!indexService.isEnabled()) return;
    indexService.removeFromIndex(slug).catch((err) => {
      console.error(`⚠️ Failed to remove location index for ${slug}:`, err);
    });
  }

  async createItem(data: CreateItemRequest): Promise<ItemData> {
    const items = await this.readItems(true);

    // Check for duplicate ID
    if (items.some(item => item.id === data.id)) {
      throw new DuplicateItemError(`Item with ID '${data.id}' already exists`);
    }
    
    // Check for duplicate slug
    if (items.some(item => item.slug === data.slug)) {
      throw new DuplicateItemError(`Item with slug '${data.slug}' already exists`);
    }

    const newItem: ItemData = {
      id: data.id,
      name: data.name,
      slug: data.slug,
      description: data.description,
      source_url: data.source_url,
      category: data.category,
      tags: data.tags,
      collections: data.collections || [],
      featured: data.featured || false,
      icon_url: data.icon_url,
      updated_at: formatDateForYaml(),
      status: data.status || 'draft',
      submitted_by: data.submitted_by || 'anonymous',
      submitted_at: formatDateForYaml(),
      location: data.location,
      relations: data.relations, // Spec 071: written only when the list has entries
    };

    try {
      // 'wx': an item another request wrote after the read above fails with EEXIST instead of being replaced
      await this.writeItem(newItem, { createOnly: true });
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'EEXIST') {
        throw new DuplicateItemError(`Item with slug '${data.slug}' already exists`);
      }
      throw error;
    }
    this.indexLocationAsync(newItem);
    return newItem;
  }

  async updateItem(id: string, data: UpdateItemRequest): Promise<ItemData> {
    const items = await this.readItems(true);
    const itemIndex = items.findIndex(item => item.id === id);
    
    if (itemIndex === -1) {
      throw new Error(`Item with ID '${id}' not found`);
    }

    const updatedItem: ItemData = {
      ...items[itemIndex],
      ...data,
      id, // Ensure ID doesn't change
      updated_at: formatDateForYaml(),
    };

    await this.writeItem(updatedItem);
    if (updatedItem.location) {
      this.indexLocationAsync(updatedItem);
    } else {
      this.removeLocationIndexAsync(updatedItem.slug);
    }
    return updatedItem;
  }

  async updateItemWithoutCommit(id: string, data: UpdateItemRequest): Promise<ItemData> {
    const items = await this.readItems(true);
    const itemIndex = items.findIndex(item => item.id === id);
    
    if (itemIndex === -1) {
      throw new Error(`Item with ID '${id}' not found`);
    }

    const updatedItem: ItemData = {
      ...items[itemIndex],
      ...data,
      id,
      updated_at: formatDateForYaml(),
    };

    await this.writeItemFile(updatedItem);
    return updatedItem;
  }

  async commitAndPushBatch(message: string): Promise<void> {
    await this.commitAndPush(message);
  }

  async reviewItem(id: string, reviewData: ReviewRequest): Promise<ItemData> {
    const items = await this.readItems(true);
    const itemIndex = items.findIndex(item => item.id === id);
    
    if (itemIndex === -1) {
      throw new Error(`Item with ID '${id}' not found`);
    }

    const updatedItem: ItemData = {
      ...items[itemIndex],
      status: reviewData.status,
      review_notes: reviewData.review_notes,
      reviewed_by: 'admin', // TODO: Get from session
      reviewed_at: formatDateForYaml(),
      updated_at: formatDateForYaml(),
    };

    await this.writeItem(updatedItem);
    // The status decides whether the item's location is public
    this.indexLocationAsync(updatedItem);
    return updatedItem;
  }

  async deleteItem(id: string): Promise<void> {
    const items = await this.readItems(true);
    const item = items.find(item => item.id === id);

    if (!item) {
      throw new Error(`Item with ID '${id}' not found`);
    }

    // Delete item file
    const dataDir = path.join(this.config.dataDir, 'data');
    const itemDir = path.join(dataDir, item.slug);
    const itemFile = path.join(itemDir, `${item.slug}.yml`);

    try {
      await fs.unlink(itemFile);
      // Try to remove directory if empty
      const remainingFiles = await fs.readdir(itemDir);
      if (remainingFiles.length === 0) {
        await fs.rmdir(itemDir);
      }

      await this.commitAndPush(`Delete item: ${item.name}`);
      this.removeLocationIndexAsync(item.slug);
    } catch (error) {
      console.error('❌ Error deleting item:', error);
      throw error;
    }
  }

  async softDeleteItem(id: string): Promise<ItemData> {
    const items = await this.readItems(true); // Include already deleted items
    const item = items.find(item => item.id === id);

    if (!item) {
      throw new Error(`Item with ID '${id}' not found`);
    }

    if (item.deleted_at) {
      throw new Error(`Item with ID '${id}' is already deleted`);
    }

    const updatedItem: ItemData = {
      ...item,
      deleted_at: formatDateForYaml(),
      updated_at: formatDateForYaml(),
    };

    await this.writeItem(updatedItem);
    this.removeLocationIndexAsync(updatedItem.slug);
    return updatedItem;
  }

  async restoreItem(id: string): Promise<ItemData> {
    const items = await this.readItems(true); // Include deleted items
    const item = items.find(item => item.id === id);

    if (!item) {
      throw new Error(`Item with ID '${id}' not found`);
    }

    if (!item.deleted_at) {
      throw new Error(`Item with ID '${id}' is not deleted`);
    }

    const updatedItem: ItemData = {
      ...item,
      deleted_at: undefined,
      updated_at: formatDateForYaml(),
    };

    await this.writeItem(updatedItem);
    this.indexLocationAsync(updatedItem);
    return updatedItem;
  }

  async findItemById(id: string, includeDeleted: boolean = false): Promise<ItemData | null> {
    const items = await this.readItems(includeDeleted);
    return items.find(item => item.id === id) || null;
  }

  async findItemBySlug(slug: string, includeDeleted: boolean = false): Promise<ItemData | null> {
    const items = await this.readItems(includeDeleted);
    return items.find(item => item.slug === slug) || null;
  }

  async getItemsPaginated(page: number = 1, limit: number = 10, options: {
    status?: string;
    categories?: string[];
    tags?: string[];
    includeDeleted?: boolean;
    submittedBy?: string;
    search?: string;
    sortBy?: 'name' | 'updated_at' | 'status' | 'submitted_at';
    sortOrder?: 'asc' | 'desc';
  } = {}): Promise<{
    items: ItemData[];
    total: number;
    page: number;
    limit: number;
    totalPages: number;
  }> {
    let allItems = await this.readItems(options.includeDeleted ?? false);

    // Apply filters
    if (options.status) {
      allItems = allItems.filter(item => item.status === options.status);
    }

    if (options.categories && options.categories.length > 0) {
      allItems = allItems.filter(item => {
        // OR logic: item must have at least one of the selected categories
        const itemCategories = Array.isArray(item.category) ? item.category : [item.category].filter(Boolean);
        return options.categories!.some(cat => itemCategories.includes(cat));
      });
    }

    if (options.tags && options.tags.length > 0) {
      // OR logic: item must have at least one of the selected tags
      allItems = allItems.filter(item => options.tags!.some(tag => item.tags.includes(tag)));
    }

    // Filter by submitter (for client item management)
    if (options.submittedBy) {
      allItems = allItems.filter(item => item.submitted_by === options.submittedBy);
    }

    // Search by name or description
    if (options.search) {
      const searchLower = options.search.toLowerCase();
      allItems = allItems.filter(item =>
        item.name.toLowerCase().includes(searchLower) ||
        item.description.toLowerCase().includes(searchLower)
      );
    }

    // Sort items
    const sortBy = options.sortBy || 'updated_at';
    const sortOrder = options.sortOrder || 'desc';

    allItems.sort((a, b) => {
      let aVal: string;
      let bVal: string;

      switch (sortBy) {
        case 'name':
          aVal = a.name.toLowerCase();
          bVal = b.name.toLowerCase();
          break;
        case 'status':
          aVal = a.status;
          bVal = b.status;
          break;
        case 'submitted_at':
          aVal = a.submitted_at || '';
          bVal = b.submitted_at || '';
          break;
        case 'updated_at':
        default:
          aVal = a.updated_at;
          bVal = b.updated_at;
          break;
      }

      if (aVal < bVal) return sortOrder === 'asc' ? -1 : 1;
      if (aVal > bVal) return sortOrder === 'asc' ? 1 : -1;
      return 0;
    });

    const total = allItems.length;
    const totalPages = Math.ceil(total / limit);
    const startIndex = (page - 1) * limit;
    const endIndex = startIndex + limit;
    const items = allItems.slice(startIndex, endIndex);

    return {
      items,
      total,
      page,
      limit,
      totalPages,
    };
  }

  private getRepositoryUrl(): string {
    return `https://github.com/${this.config.owner}/${this.config.repo}`;
  }

  /**
   * isomorphic-git `onAuth` / `onAuthFailure` for the data repo: the platform's
   * per-site broker token when configured, else this service's static token.
   */
  private getAuth() {
    return siteGitAuthCallbacks(this.config.token);
  }

  private getCommitter(): ICommitter {
    return {
      name: 'Ever Works Admin',
      email: 'admin@everworks.com',
    };
  }

  private scheduleBackgroundSync(): void {
    if (this.syncInProgress) return;
    
    setTimeout(() => {
      this.performBackgroundSync();
    }, 30000); // 30 seconds
  }

  private async performBackgroundSync(): Promise<void> {
    if (this.syncInProgress) return;
    
    this.syncInProgress = true;
    console.log('🔄 Performing background sync...');
    
    try {
      await this.pushPendingChanges();
    } catch (error) {
      console.error('❌ Background sync failed:', error);
      // Schedule another retry in 5 minutes
      setTimeout(() => {
        this.syncInProgress = false;
        this.performBackgroundSync();
      }, 300000); // 5 minutes
    } finally {
      this.syncInProgress = false;
    }
  }

  private async pushPendingChanges(): Promise<void> {
    if (!this.pendingChanges) return;
    
    try {
      const git = (await import('isomorphic-git')).default;
      const http = (await import('isomorphic-git/http/node')).default;

      // Stage all changes, deleted files included
      await stageWorkTreeChanges({ fs, dir: this.config.dataDir });

      // Commit changes
      const committer = this.getCommitter();
      await git.commit({
        fs,
        dir: this.config.dataDir,
        message: `Background sync: Update items - ${new Date().toISOString()}`,
        author: committer,
        committer: committer,
      });

      // Push to GitHub
      const auth = this.getAuth();
      await git.push({
        ...auth,
        fs,
        http,
        dir: this.config.dataDir,
      });

      console.log('✅ Pending changes pushed to GitHub');
      this.pendingChanges = null;
    } catch (error) {
      console.error('❌ Failed to push pending changes:', error);
      throw error;
    }
  }

  async getSyncStatus(): Promise<{
    hasPendingChanges: boolean;
    syncInProgress: boolean;
    lastSyncAttempt?: string;
  }> {
    return {
      hasPendingChanges: this.pendingChanges !== null,
      syncInProgress: this.syncInProgress,
    };
  }
}

export async function createItemGitService(config: ItemGitServiceConfig): Promise<ItemGitService> {
  const service = new ItemGitService(config);
  await service.initialize();
  return service;
} 
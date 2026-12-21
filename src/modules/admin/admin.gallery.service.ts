import { supabase } from '../../config/supabase';

const BUCKET = 'admin-uploads';
export const GALLERY_FOLDERS = ['gallery', 'products', 'merchants', 'avatars'] as const;
type GalleryFolder = (typeof GALLERY_FOLDERS)[number];

export type GalleryFile = {
    url: string;
    name: string;
    path: string;
    folder: GalleryFolder;
    size: number | null;
    created_at: string | null;
};

const PER_FOLDER_LIMIT = 200;

/**
 * The gallery is the storage bucket itself. Everything uploaded through the admin (products, merchants, avatars and
 * gallery) shows up here, so there is no separate index to keep in step. Only files in the `gallery` folder can be
 * deleted from here: the other folders are referenced by products and merchants.
 */
export class AdminGalleryService {
    async list(opts: { folder?: string; search?: string; limit?: number }) {
        const wanted: GalleryFolder[] = (GALLERY_FOLDERS as readonly string[]).includes(String(opts.folder))
            ? [opts.folder as GalleryFolder]
            : [...GALLERY_FOLDERS];
        const limit = Math.min(Math.max(Number(opts.limit) || 120, 1), 400);
        const search = String(opts.search || '').trim().toLowerCase();

        const files: GalleryFile[] = [];
        try {
            await Promise.all(
                wanted.map(async (folder) => {
                    const { data, error } = await supabase.storage.from(BUCKET).list(folder, {
                        limit: PER_FOLDER_LIMIT,
                        sortBy: { column: 'created_at', order: 'desc' },
                    });
                    if (error || !data) return;
                    for (const item of data) {
                        // Folders come back without an id; skip placeholders.
                        if (!item.id || item.name.startsWith('.')) continue;
                        const path = `${folder}/${item.name}`;
                        const { data: pub } = supabase.storage.from(BUCKET).getPublicUrl(path);
                        const size = Number((item.metadata as Record<string, unknown> | null)?.size);
                        files.push({
                            url: pub.publicUrl,
                            name: item.name,
                            path,
                            folder,
                            size: Number.isFinite(size) ? size : null,
                            created_at: item.created_at ?? null,
                        });
                    }
                }),
            );
        } catch {
            return { success: true, data: [] as GalleryFile[] };
        }

        const filtered = search ? files.filter((f) => f.name.toLowerCase().includes(search)) : files;
        filtered.sort((a, b) => String(b.created_at || '').localeCompare(String(a.created_at || '')));
        return { success: true, data: filtered.slice(0, limit) };
    }

    async remove(path: unknown) {
        const value = String(path || '').trim();
        if (!/^gallery\/[A-Za-z0-9._-]+$/.test(value)) {
            return { success: false, message: 'Only files in the gallery folder can be deleted here.' };
        }
        const { error } = await supabase.storage.from(BUCKET).remove([value]);
        if (error) return { success: false, message: error.message };
        return { success: true, message: 'File deleted' };
    }
}

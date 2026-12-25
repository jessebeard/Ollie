/**
 * FileScanner - Handles directory scanning using File System Access API
 */
export class FileScanner {
    /**
     * Request user to select a directory and return file handles
     * @param {string} pattern - Glob pattern or extension to filter (e.g. '*.jpg')
     * @returns {Promise<Array<FileSystemFileHandle>>}
     */
    static async scanDirectory(pattern = '*.*') {
        const pickerHost = /** @type {any} */ (window);
        if (typeof window === 'undefined' || !pickerHost.showDirectoryPicker) {
            throw new Error('File System Access API not supported in this environment');
        }

        try {
            const dirHandle = await pickerHost.showDirectoryPicker();
            const files = [];

            for await (const entry of dirHandle.values()) {
                if (entry.kind === 'file') {
                    if (this.matchesPattern(entry.name, pattern)) {
                        files.push(entry);
                    }
                }
            }

            files.sort((a, b) => a.name.localeCompare(b.name));

            return files;
        } catch (error) {
            if (error.name === 'AbortError') {
                return []; 
            }
            throw error;
        }
    }

    /**
     * Simple pattern matching for filenames
     * @param {string} filename 
     * @param {string} pattern 
     * @returns {boolean}
     */
    /**
     * Collects JPEG file handles from an already-open directory handle.
     *
     * @param {FileSystemDirectoryHandle} dirHandle
     * @returns {Promise<Array<FileSystemFileHandle>>}
     */
    static async getJpegHandles(dirHandle) {
        const handles = [];
        for await (const entry of dirHandle.values()) {
            if (entry.kind === 'file' && (this.matchesPattern(entry.name, '*.jpg') || this.matchesPattern(entry.name, '*.jpeg'))) {
                handles.push(/** @type {FileSystemFileHandle} */ (entry));
            }
        }
        handles.sort((a, b) => a.name.localeCompare(b.name));
        return handles;
    }

    static matchesPattern(filename, pattern) {
        if (!pattern || pattern === '*.*' || pattern === '*') return true;

        if (pattern.startsWith('*.')) {
            const ext = pattern.slice(1); 
            return filename.toLowerCase().endsWith(ext.toLowerCase());
        }

        return filename === pattern;
    }
}

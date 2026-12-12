'use client';
import { cn } from '@heroui/react';
import { Search, X } from 'lucide-react';
import { useContext, useLayoutEffect, useRef } from 'react';
import { SearchFocusHandoffContext } from '@/components/filters/context/filter-context';
import { claimSearchFocus, releaseSearchFocus } from '@/lib/utils/search-focus-handoff';

interface SearchInputProps {
  searchTerm: string;
  setSearchTerm: (term: string) => void;
  className?: string;
}

export const SearchInput = ({ searchTerm, setSearchTerm, className }: SearchInputProps) => {
  const inputRef = useRef<HTMLInputElement>(null);
  const focusHandoff = useContext(SearchFocusHandoffContext);

  // Inside a filter scope, a box that replaces this one in the same commit keeps its focus and
  // caret: the first search edit on `/` remounts the listing (cached twin -> dynamic route).
  useLayoutEffect(() => {
    const input = inputRef.current;
    if (!input || !focusHandoff) return;
    claimSearchFocus(focusHandoff, input);
    return () => releaseSearchFocus(focusHandoff, input);
  }, [focusHandoff]);

  return (
    <div className="relative">
      <div
        className={cn(
          'bg-gray-100 dark:bg-transparent backdrop-blur-md rounded-xs px-1 border border-gray-200 dark:border-white/6 transition-all duration-300 outline-0',
          className
        )}
      >
        <div className="absolute inset-y-0 left-0 pl-3.5 flex items-center pointer-events-none">
          <Search className="h-4 w-4 text-gray-500 dark:text-gray-400" />
        </div>
        <input
          ref={inputRef}
          type="search"
          role="searchbox"
          aria-label="Search"
          placeholder="Search..."
          value={searchTerm}
          onChange={(e) => setSearchTerm(e.target.value)}
          className={cn(
            'pl-8 py-2 w-full bg-transparent text-gray-800 dark:text-white placeholder-gray-500 dark:placeholder-gray-400 text-sm outline-none focus:border-none focus-within:border-none',
            className
          )}
          style={{ background: 'transparent' }}
          maxLength={20}
        />
        {searchTerm && (
          <button
            onClick={() => setSearchTerm('')}
            className="absolute inset-y-0 right-0 pr-3.5 flex items-center text-gray-400 hover:text-gray-600 dark:hover:text-gray-300 transition-colors"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        )}
      </div>
    </div>
  );
};

import { useState } from "react";
import { Check, ChevronRight } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { Command, CommandEmpty, CommandInput, CommandItem, CommandList } from "@/components/ui/command";
import { cn } from "@/lib/utils";

/** Searchable, keyboard-usable picker for long master lists (filters on code and name). */
export function SearchPick({ value, onChange, options, placeholder, disabled, ariaLabel }: { value?: string; onChange: (v: string) => void; options: { v: string; label: string; search: string }[]; placeholder: string; disabled?: boolean; ariaLabel?: string }) {
  const [open, setOpen] = useState(false);
  const cur = options.find((o) => o.v === value);
  return (
    <Popover open={open} onOpenChange={setOpen}>
      <PopoverTrigger asChild>
        <Button type="button" variant="outline" role="combobox" aria-expanded={open} aria-label={ariaLabel} disabled={disabled} className="h-14 w-full justify-between text-lg font-normal">
          <span className={cn("truncate", !cur && "text-muted-foreground")}>{cur?.label ?? placeholder}</span><ChevronRight className="h-4 w-4 rotate-90 opacity-60" />
        </Button>
      </PopoverTrigger>
      <PopoverContent className="w-[--radix-popover-trigger-width] p-0" align="start">
        <Command filter={(val, q) => (val.toLowerCase().includes(q.toLowerCase()) ? 1 : 0)}>
          <CommandInput className="h-12 text-base" placeholder="Type code or name…" />
          <CommandList className="max-h-72">
            <CommandEmpty>No match.</CommandEmpty>
            {options.map((o) => (
              <CommandItem key={o.v} value={`${o.search} ${o.v}`} className="h-11 text-base" onSelect={() => { onChange(o.v); setOpen(false); }}>
                {value === o.v && <Check className="mr-2 h-4 w-4" />}{o.label}
              </CommandItem>
            ))}
          </CommandList>
        </Command>
      </PopoverContent>
    </Popover>
  );
}

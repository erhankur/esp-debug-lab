"""Decodes the blocks of a heap with the types that the ELF file has.

It gets the ELF file, a core dump with the RAM of the chip and a JSON file with the `blocks`, the
`tasks` and the `variables` that point to blocks. A pointer in the C code has a type, so the block
it points to has that type too, and its own pointers lead to more blocks. GDB runs this file as well.
"""
import json
import subprocess
import sys

try:
    import gdb
except ImportError:
    gdb = None

LONGEST = 200  # So many letters of a value are kept.
ROWS = 120  # So many fields of a block.
ALL = 20000  # So many fields of all blocks.
ITEMS = 256  # So many elements of an array are searched for pointers.
STEPS = 200000  # So many values are searched in all.
# C libraries and static memory see a queue of FreeRTOS only as bytes.
QUEUES = ('__lock', 'xSTATIC_QUEUE')


class Decoder:
    def __init__(self, given):
        # With task tracking, ESP-IDF keeps the task in front of the data.
        try:
            self.heap = gdb.lookup_type('struct heap_t_')
            tracked = 4 * any(one.name == 'name' for one in self.heap.fields())
        except gdb.error:
            self.heap, tracked = None, 0
        self.blocks = {address + skip + tracked: (address, size - tracked) for address, skip, size in given['blocks']}
        self.found = {}
        self.waiting = []
        self.bytes = []  # A type of one byte says little, so any other goes first.
        self.left = ALL
        self.steps = STEPS
        self.names = {one['task']: one['name'] for one in given['tasks']}

    def give(self, address, kind, by):
        """Notes that a block can have this type."""
        plain = kind.strip_typedefs()
        if address in self.blocks and plain.code not in (gdb.TYPE_CODE_VOID, gdb.TYPE_CODE_FUNC) and plain.sizeof:
            if plain.tag in QUEUES:
                kind = gdb.lookup_type('struct QueueDefinition')
            (self.waiting if plain.sizeof > 1 else self.bytes).append((address, kind.unqualified(), by))

    def follow(self, value, by, depth=0):
        """Looks for pointers in a value, and gives their targets the type that they have."""
        kind = value.type.strip_typedefs()
        self.steps -= 1
        if depth > 8 or self.steps < 0:
            return
        if kind.code == gdb.TYPE_CODE_PTR:
            self.give(int(value), kind.target(), by)
        elif kind.code == gdb.TYPE_CODE_ARRAY:
            first, last = kind.range()
            if kind.target().strip_typedefs().code in (gdb.TYPE_CODE_PTR, gdb.TYPE_CODE_STRUCT, gdb.TYPE_CODE_UNION, gdb.TYPE_CODE_ARRAY):
                for at in range(first, min(last + 1, first + ITEMS)):
                    self.follow(value[at], dict(by, path=f"{by['path']}[{at}]"), depth + 1)
        elif kind.code in (gdb.TYPE_CODE_STRUCT, gdb.TYPE_CODE_UNION):
            for field in kind.fields():
                if hasattr(field, 'bitpos'):
                    path = '.'.join(one for one in (by['path'], field.name) if one)
                    self.follow(value[field], dict(by, path=path), depth + 1)

    def text(self, value):
        try:
            return value.format_string(max_elements=32, repeat_threshold=8, symbols=True, pretty_structs=False)[:LONGEST]
        except (gdb.error, UnicodeError):
            return '?'

    def rows(self, value, name, at, depth, rows):
        """The fields of a value, one below the other, with their place in the block."""
        if len(rows) >= ROWS or self.left <= 0:
            return
        self.left -= 1
        kind = value.type.strip_typedefs()
        row = dict(name=name[:LONGEST], type=str(value.type)[:LONGEST], at=at, size=kind.sizeof, depth=depth)
        rows.append(row)
        if depth < 6 and kind.code in (gdb.TYPE_CODE_STRUCT, gdb.TYPE_CODE_UNION):
            for field in kind.fields():
                if hasattr(field, 'bitpos'):
                    self.rows(value[field], field.name or '(no name)', at + field.bitpos // 8, depth + 1, rows)
        elif depth < 6 and kind.code == gdb.TYPE_CODE_ARRAY and kind.target().strip_typedefs().code in (gdb.TYPE_CODE_STRUCT, gdb.TYPE_CODE_UNION, gdb.TYPE_CODE_ARRAY):
            first, last = kind.range()
            for index in range(first, last + 1):
                if len(rows) >= ROWS or self.left <= 0:
                    break
                self.rows(value[index], f'[{index}]', at + (index - first) * kind.target().sizeof, depth + 1, rows)
        else:
            row['value'] = self.text(value)
            # An address or a register is easier to read with its hexadecimal number.
            if kind.code == gdb.TYPE_CODE_INT and abs(int(value)) > 0xffff:
                row['value'] += f' (0x{int(value) % (1 << 8 * kind.sizeof):x})'
            if kind.code == gdb.TYPE_CODE_PTR:
                row['to'] = int(value)

    def says(self, value):
        """What a structure of FreeRTOS means, in words."""
        kind = value.type.strip_typedefs().tag
        if kind == 'tskTaskControlBlock':
            return [f"The task has priority {int(value['uxPriority'])}."]
        if kind != 'QueueDefinition':
            return []
        said = []
        count, most = int(value['uxMessagesWaiting']), int(value['uxLength'])
        if int(value['pcHead']) == 0:
            holder = int(value['u']['xSemaphore']['xMutexHolder'])
            said.append(f"It is a mutex, held by {'the task ' + self.names[holder] if holder in self.names else 'a task that is not known'}." if holder else 'It is a mutex and it is free.')
        elif int(value['uxItemSize']) == 0:
            said.append(f'It is a semaphore with a count of {count} of {most}.')
        else:
            said.append(f"It is a queue with {count} of {most} items, each of {int(value['uxItemSize'])} bytes{', so it is full' if count == most else ''}.")
        for name, what in (('xTasksWaitingToReceive', 'to take from it'), ('xTasksWaitingToSend', 'to give to it')):
            tasks = int(value[name]['uxNumberOfItems'])
            if tasks:
                said.append(f"{tasks} {'task waits' if tasks == 1 else 'tasks wait'} {what}.")
        return said

    def decode(self, address, kind, by):
        start, room = self.blocks[address]
        plain = kind.strip_typedefs()
        found = self.found[start] = dict(by, type=str(kind)[:LONGEST])
        # The allocator can give some bytes more than what was asked for.
        count = room // plain.sizeof
        if count < 1:
            found['needs'] = plain.sizeof
            return
        if plain.sizeof == 1:
            text = gdb.selected_inferior().read_memory(address, min(room, 2000)).tobytes().split(b'\0')[0].decode(errors='replace')
            if plain.name == 'char' and text and all(one.isprintable() or one in '\r\n\t' for one in text):
                found['text'] = text
            return
        # The items of a queue are behind it in the same block, and they are no queues.
        if count > 1 and room % plain.sizeof < 16 and plain.tag != 'QueueDefinition':
            found['count'] = count
            kind = kind.array(count - 1)
        value = gdb.Value(address).cast(kind.pointer()).dereference()
        self.follow(value, dict(path='', of=start))
        rows = []
        self.rows(value, '', address - start, 0, rows)
        # The first row is the whole thing, which has a name already.
        found['rows'] = rows[1:] or rows
        found['more'] = len(rows) >= ROWS or self.left <= 0
        found['says'] = self.says(value)

    def run(self, given):
        for one in given['tasks']:
            self.give(one['task'], gdb.lookup_type('TCB_t'), dict(path='', task=one['name']))
        for name, address in given['variables']:
            for symbol in [*gdb.lookup_static_symbols(name), gdb.lookup_global_symbol(name)]:
                try:
                    if symbol and int(symbol.value().address) == address:
                        value = symbol.value()
                        self.follow(value, dict(path=name))
                        # The list of heaps does not begin with the first one of their block.
                        if name == 'registered_heaps' and self.heap:
                            self.array(value['slh_first'], self.heap, dict(path=name))
                        break
                except (gdb.error, TypeError):
                    pass
        # Decoding a block finds more of them.
        while (self.waiting or self.bytes) and self.left > 0:
            one = (self.waiting or self.bytes).pop(0)
            start = self.blocks[one[0]][0]
            if start not in self.found:
                try:
                    self.decode(*one)
                except (gdb.error, TypeError, ValueError):
                    self.found.pop(start, None)
        return self.found

    def array(self, at, kind, by):
        for _ in range(32):
            if not int(at):
                break
            self.give(int(at), kind, by)
            at = at['next']['sle_next']


if gdb:
    with open(source) as file:  # noqa: F821, the command line gives it.
        asked = json.load(file)
    print('BLOCKS ' + json.dumps(Decoder(asked).run(asked)))
elif __name__ == '__main__':
    elf, core, blocks = sys.argv[1:]
    done = subprocess.run(
        ['riscv32-esp-elf-gdb', '-nx', '-batch', '-iex', 'set auto-load off', '-ex', f'python source = {blocks!r}', '-x', __file__, elf, core],
        stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30,
    )
    print(next(line for line in done.stdout.splitlines() if line.startswith('BLOCKS '))[7:])

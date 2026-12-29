"""Finds the functions of static variables, and fields and elements with the types that the ELF file has.

GDB runs this file. `asked` has a list of variables for each name that was typed. Each has its address,
its name, its source file and the steps from there to the part, which are names of fields and numbers of
elements. Nothing is read from a chip.
"""
import json

import gdb


def lies_at(symbol, address):
    """Whether this variable lies there. One that the compiler has removed lies nowhere."""
    place = symbol.value().address
    return place is not None and int(place) == address


def blocks(file):
    """The blocks of code of all functions in this source file."""
    try:
        gdb.execute(f"list '{file}':1,1", to_string=True)
    except gdb.error:
        pass  # The source may be missing, and GDB knows the file all the same.
    place = gdb.decode_line()[1]
    table = (place[0] if isinstance(place, tuple) else place).symtab
    seen = set()
    for line in (table.linetable() or []) if table and table.filename.split('/')[-1] == file else []:
        block = gdb.block_for_pc(line.pc)
        while block and not block.is_static and not block.is_global and block not in seen:
            seen.add(block)
            yield block
            block = block.superblock


def variable(name, address, file):
    """The value of a variable, and the function that it is in."""
    for symbol in [*gdb.lookup_static_symbols(name), gdb.lookup_global_symbol(name)]:
        if symbol and symbol.is_variable and lies_at(symbol, address):
            return symbol.value(), None
    for block in blocks(file) if file else []:
        for symbol in block:
            if symbol.name == name and symbol.addr_class == gdb.SYMBOL_LOC_STATIC and lies_at(symbol, address):
                while not block.function:
                    block = block.superblock
                return symbol.value(), block.function.name
    return None, None


def fields(kind):
    """The fields by name. Those of a part without a name belong to the whole."""
    found = {}
    for field in kind.fields():
        if hasattr(field, 'bitpos'):
            found.update({field.name: field} if field.name else fields(field.type.strip_typedefs()))
    return found


def part(value, path, steps):
    if value is None:
        raise ValueError(f'The ELF file has no debug information for {path}.')
    for step in steps:
        kind = value.type.strip_typedefs()
        if isinstance(step, int):
            if kind.code != gdb.TYPE_CODE_ARRAY:
                raise ValueError(f'{path} is no array.')
            first, last = kind.range()
            if not first <= step <= last:
                raise ValueError(f'{path} has only {last + 1 - first} elements, counted from 0.')
            value, path = value[step], f'{path}[{step}]'
        else:
            if kind.code == gdb.TYPE_CODE_PTR:
                raise ValueError(f'{path} is a pointer. Only what lies in the variable itself can be named.')
            if kind.code not in (gdb.TYPE_CODE_STRUCT, gdb.TYPE_CODE_UNION):
                raise ValueError(f'{path} has no fields.')
            known = fields(kind)
            if step not in known:
                raise ValueError(f"{path} has no field {step}. It has {', '.join([*known][:12])}{' and more' if len(known) > 12 else ''}.")
            if known[step].bitsize:
                raise ValueError(f'{path}.{step} has only some bits of a byte, which the chip cannot watch alone.')
            value, path = value[step], f'{path}.{step}'
    return {'address': int(value.address), 'size': value.type.sizeof}


def answer(address, name, file, steps):
    value, function = variable(name, address, file)
    try:
        return {'function': function, **(part(value, name, steps) if steps else {})}
    except ValueError as error:
        return {'function': function, 'problem': str(error)}


print('FIELDS ' + json.dumps([[answer(*one) for one in each] for each in asked]))  # noqa: F821, the command line gives it.

"""Finds fields of structures and elements of arrays with the types that the ELF file has.

GDB runs this file. `asked` has the address of each variable, its name and the steps from there to the
part, which are names of fields and numbers of elements. Nothing is read from a chip.
"""
import json

import gdb


def variable(name, address):
    for symbol in [*gdb.lookup_static_symbols(name), gdb.lookup_global_symbol(name)]:
        if symbol and symbol.is_variable and int(symbol.value().address) == address:
            return symbol.value()
    raise ValueError(f'The ELF file has no debug information for {name}.')


def fields(kind):
    """The fields by name. Those of a part without a name belong to the whole."""
    found = {}
    for field in kind.fields():
        if hasattr(field, 'bitpos'):
            found.update({field.name: field} if field.name else fields(field.type.strip_typedefs()))
    return found


def part(address, name, steps):
    value, path = variable(name, address), name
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


def answer(one):
    try:
        return part(*one)
    except ValueError as error:
        return {'problem': str(error)}


print('FIELDS ' + json.dumps([answer(one) for one in asked]))  # noqa: F821, the command line gives it.

"""Lists the tasks of a halted app and the revision of its chip, with the tools of ESP-IDF.

It gets the ELF file, a core dump with the RAM of the chip, the name of the chip, the address of
its efuses and their words. GDB with freertos-gdb finds the tasks, and esptool knows the efuses.
A task that waits for a mutex has its address and the task that holds it.
Each task has its priority, its state and how many ticks it still sleeps. After a watchdog fired, the tasks
that did not reset it are wanted too, and what each core was doing.
GDB also tells where the fields of a heap, a queue and an event group are, which depends on the settings
of the app.
"""
import importlib.util
import json
import os
import subprocess
import sys

IN_GDB = """
import gdb, itertools, json, sys
sys.path.insert(0, {place!r})
from freertos_gdb.common import FreeRtosList
from freertos_gdb.task import TaskLists
def title(task):
    try:
        return task['pcTaskName'].string(errors='replace')
    except (gdb.error, UnicodeError):
        return '?'
def waits(task):
    # A mutex is a queue without items. The place is a guess until all of that fits.
    at = int(task['xEventListItem']['pxContainer'])
    if not at:
        return {{}}
    kind = gdb.lookup_type('Queue_t')
    place = at - next(one.bitpos // 8 for one in kind.fields() if one.name == 'xTasksWaitingToReceive')
    queue = gdb.Value(place).cast(kind.pointer()).dereference()
    if any(int(queue[name]) for name in ('pcHead', 'uxItemSize', 'uxMessagesWaiting')) or int(queue['uxLength']) != 1:
        return {{}}
    forever = int(task['xStateListItem']['pxContainer']) == int(gdb.parse_and_eval('&xSuspendedTaskList'))
    return dict(mutex=place, holder=int(queue['u']['xSemaphore']['xMutexHolder']), forever=forever)
def state(task, name):
    names = [one.name for one in task.type.fields()]
    core = int(task['xCoreID']) if 'xCoreID' in names else 0
    if 'uxCoreAffinityMask' in names:
        core = int(task['uxCoreAffinityMask']) - 1  # The SMP kernel has a mask, which is 1 or 2 for a single core.
    found = dict(state=name, priority=int(task['uxPriority']), core=core if core in (0, 1) else None)
    # A task that waits without a timeout is in the same list as one that vTaskSuspend() stopped.
    notes = task['ucNotifyState']
    if name == 'suspended' and (int(task['xEventListItem']['pxContainer']) or any(int(notes[at]) == 1 for at in range(notes.type.range()[1] + 1))):
        found.update(state='blocked')
    if name.startswith('delayed'):
        found.update(state='delayed', ticks=(int(task['xStateListItem']['xItemValue']) - int(gdb.parse_and_eval('xTickCount'))) & 0xffffffff)
    return found
tasks = {{}}
for one in TaskLists:
    try:
        value = gdb.parse_and_eval(one.symbol)
        lists = [value[at] for at in range(min(value.type.range()[1] + 1, 100))] if value.type.code == gdb.TYPE_CODE_ARRAY else [value]
    except gdb.error:
        continue
    for items in lists:
        # The crash can have broken a list. The tasks before that place still count.
        try:
            for task in itertools.islice(FreeRtosList(items, 'TCB_t', check_length=True), 500):
                it = task.dereference()
                tasks[int(task)] = dict(task=int(task), size=it.type.sizeof, top=int(it['pxTopOfStack']), stack=int(it['pxStack']), end=int(it['pxEndOfStack']), lost=[int(it[item]['pvOwner'].address) for item in ('xStateListItem', 'xEventListItem') if int(it[item]['pvOwner']) != int(task)], name=title(it))
                for more in (lambda: state(it, one.state), lambda: waits(it)):
                    try:
                        tasks[int(task)].update(more())
                    except (gdb.error, StopIteration):
                        pass  # The usual core dump does not have all of it.
        except gdb.error:
            pass
total = int(gdb.parse_and_eval('uxCurrentNumberOfTasks'))
try:
    fields = {{one.name: one.bitpos // 8 for one in gdb.parse_and_eval('registered_heaps')['slh_first'].type.target().fields()}}
    heap = dict(lock=fields['heap_mux'], **{{name: fields[name] for name in ('caps', 'start', 'end', 'heap', 'next')}})
except Exception:
    heap = None  # The tasks are worth showing without it.
def layout(kind, optional=(), **names):
    # An app without event groups does not have their type.
    try:
        fields = {{one.name: one.bitpos // 8 for one in gdb.lookup_type(kind).fields()}}
        return {{key: fields.get(name) if key in optional else fields[name] for key, name in names.items()}}
    except Exception:
        return None
def each_core(name):
    value = gdb.parse_and_eval(name)
    return [int(value[core]) for core in range(value.type.range()[1] + 1)]
def late():
    # A user has a name and no task.
    found, one = [], gdb.parse_and_eval('p_twdt_obj').dereference()['entries_slist']['slh_first']
    for _ in range(100):
        if not int(one):
            break
        if not int(one['has_reset']):
            found.append(dict(task=int(one['task_handle'])) if int(one['task_handle']) else dict(user=one['user_name'].string(errors='replace')))
        one = one['slist_entry']['sle_next']
    return found
def attempt(work):
    try:
        return work()
    except Exception:
        return None  # The usual core dump does not have it, and other versions of ESP-IDF may have other names.
watchdog = dict(late=attempt(late), running=attempt(lambda: each_core('pxCurrentTCBs')), critical=attempt(lambda: each_core('port_uxCriticalNesting')), interrupt=attempt(lambda: each_core('port_uxInterruptNesting')))
queue = layout('Queue_t', ('type',), send='xTasksWaitingToSend', receive='xTasksWaitingToReceive', count='uxMessagesWaiting', length='uxLength', size='uxItemSize', type='ucQueueType', lock='xQueueLock')
events = layout('EventGroup_t', list='xTasksWaitingForBits', fixed='ucStaticallyAllocated', lock='xEventGroupLock')
print('TASKS ' + json.dumps(dict(tasks=list(tasks.values()), total=total, heap=heap, watchdog=watchdog, objects=dict(queue=queue, events=events))))
"""


def tasks(elf, core):
    place = os.path.dirname(os.path.dirname(importlib.util.find_spec('freertos_gdb').origin))
    done = subprocess.run(
        ['riscv32-esp-elf-gdb', '-nx', '-batch', '-iex', 'set auto-load off', '-ex', f'python exec({IN_GDB.format(place=place)!r})', elf, core],
        stdin=subprocess.DEVNULL, capture_output=True, text=True, timeout=30,
    )
    return json.loads(next(line for line in done.stdout.splitlines() if line.startswith('TASKS '))[6:])


def revision(chip, address, words):
    from esptool.targets import CHIP_DEFS

    rom = CHIP_DEFS[chip].__new__(CHIP_DEFS[chip])
    rom.read_reg = lambda place, *_: words[(place - address) // 4]
    return rom.get_major_chip_version() * 100 + rom.get_minor_chip_version()


def attempt(work, *given):
    # One answer is worth showing without the other.
    try:
        return work(*given)
    except Exception:
        return None


if __name__ == '__main__':
    elf, core, chip, address, *words = sys.argv[1:]
    print(json.dumps({
        **(attempt(tasks, elf, core) or {}),
        'revision': attempt(revision, chip, int(address), [int(one) for one in words]) if words else None,
    }))

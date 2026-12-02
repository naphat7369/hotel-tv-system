import { useMemo, useState } from 'react';

export interface RoomGroup {
  id: string;
  name: string;
  description?: string | null;
  color?: string | null;
  roomNumbers: string[];
}

export const GROUP_COLORS = ['#6366f1', '#0ea5e9', '#10b981', '#f59e0b', '#ef4444', '#ec4899', '#8b5cf6', '#64748b'];

const backendUrl = () => `http://${window.location.hostname}:3000`;

export const fetchRoomGroups = async (): Promise<RoomGroup[]> => {
  const res = await fetch(`${backendUrl()}/api/v1/mdm/room-groups`);
  if (!res.ok) throw new Error('Failed to fetch room groups');
  return res.json();
};

/** Expand "1801-1805, 1810" into a list of room numbers. */
const parseRoomInput = (input: string): string[] => {
  const out: string[] = [];
  for (const token of input.split(/[,\s\n]+/)) {
    const t = token.trim();
    if (!t) continue;
    const m = t.match(/^(\d+)\s*-\s*(\d+)$/);
    if (m) {
      const from = parseInt(m[1], 10);
      const to = parseInt(m[2], 10);
      if (to >= from && to - from <= 500) {
        for (let n = from; n <= to; n++) out.push(String(n).padStart(m[1].length, '0'));
        continue;
      }
    }
    out.push(t);
  }
  return out;
};

const sortRooms = (rooms: Iterable<string>) =>
  Array.from(new Set(rooms)).sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));

interface Props {
  groups: RoomGroup[];
  knownRooms: string[];
  onClose: () => void;
  onChanged: () => void;
  initialRooms?: string[];
}

interface Draft {
  id?: string;
  name: string;
  description: string;
  color: string;
  rooms: Set<string>;
}

const emptyDraft = (rooms: string[] = []): Draft => ({
  name: '',
  description: '',
  color: GROUP_COLORS[0],
  rooms: new Set(rooms)
});

export const RoomGroupManager = ({ groups, knownRooms, onClose, onChanged, initialRooms }: Props) => {
  const [draft, setDraft] = useState<Draft | null>(initialRooms && initialRooms.length ? emptyDraft(initialRooms) : null);
  const [roomInput, setRoomInput] = useState('');
  const [roomFilter, setRoomFilter] = useState('');
  const [saving, setSaving] = useState(false);

  // All rooms the picker should show: rooms with devices + rooms already in the draft
  const pickerRooms = useMemo(() => {
    const all = sortRooms([...knownRooms, ...(draft ? Array.from(draft.rooms) : [])]);
    const f = roomFilter.trim();
    return f ? all.filter(r => r.includes(f)) : all;
  }, [knownRooms, draft, roomFilter]);

  // Group picker rooms by floor prefix (all but last 2 digits) for easier selection
  const roomsByFloor = useMemo(() => {
    const map = new Map<string, string[]>();
    for (const r of pickerRooms) {
      const floor = /^\d{3,}$/.test(r) ? r.slice(0, -2) : 'Other';
      if (!map.has(floor)) map.set(floor, []);
      map.get(floor)!.push(r);
    }
    return Array.from(map.entries());
  }, [pickerRooms]);

  const startEdit = (g: RoomGroup) => {
    setDraft({
      id: g.id,
      name: g.name,
      description: g.description || '',
      color: g.color || GROUP_COLORS[0],
      rooms: new Set(g.roomNumbers)
    });
    setRoomInput('');
    setRoomFilter('');
  };

  const toggleRoom = (room: string) => {
    if (!draft) return;
    const rooms = new Set(draft.rooms);
    rooms.has(room) ? rooms.delete(room) : rooms.add(room);
    setDraft({ ...draft, rooms });
  };

  const setRooms = (list: string[], selected: boolean) => {
    if (!draft) return;
    const rooms = new Set(draft.rooms);
    list.forEach(r => (selected ? rooms.add(r) : rooms.delete(r)));
    setDraft({ ...draft, rooms });
  };

  const addTypedRooms = () => {
    const parsed = parseRoomInput(roomInput);
    if (!parsed.length) return;
    setRooms(parsed, true);
    setRoomInput('');
  };

  const save = async () => {
    if (!draft) return;
    if (!draft.name.trim()) {
      alert('กรุณาระบุชื่อกลุ่ม (Group name is required)');
      return;
    }
    if (draft.rooms.size === 0) {
      alert('กรุณาเลือกอย่างน้อย 1 ห้อง (Select at least one room)');
      return;
    }
    setSaving(true);
    try {
      const body = JSON.stringify({
        name: draft.name.trim(),
        description: draft.description.trim() || null,
        color: draft.color,
        roomNumbers: sortRooms(draft.rooms)
      });
      const res = await fetch(
        `${backendUrl()}/api/v1/mdm/room-groups${draft.id ? `/${draft.id}` : ''}`,
        { method: draft.id ? 'PUT' : 'POST', headers: { 'Content-Type': 'application/json' }, body }
      );
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        alert(err.error || 'Failed to save group');
        return;
      }
      setDraft(null);
      onChanged();
    } catch (e) {
      console.error(e);
      alert('Network error');
    } finally {
      setSaving(false);
    }
  };

  const remove = async (g: RoomGroup) => {
    if (!confirm(`Delete room group "${g.name}"?`)) return;
    try {
      const res = await fetch(`${backendUrl()}/api/v1/mdm/room-groups/${g.id}`, { method: 'DELETE' });
      if (!res.ok) {
        const err = await res.json().catch(() => ({}));
        alert(err.error || 'Failed to delete group');
        return;
      }
      if (draft?.id === g.id) setDraft(null);
      onChanged();
    } catch (e) {
      console.error(e);
      alert('Network error');
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/50 p-4" onClick={onClose}>
      <div
        className="bg-white dark:bg-slate-800 text-gray-900 dark:text-slate-100 rounded-2xl shadow-xl border border-gray-200 dark:border-slate-700 w-full max-w-5xl max-h-[90vh] flex flex-col overflow-hidden"
        onClick={e => e.stopPropagation()}
      >
        {/* Header */}
        <div className="flex items-center justify-between px-6 py-4 border-b border-gray-200 dark:border-slate-700">
          <div>
            <h2 className="text-xl font-bold text-gray-900 dark:text-white">🏷️ Room Groups (กลุ่มห้อง)</h2>
            <p className="text-xs text-gray-500 dark:text-slate-400 mt-0.5">
              กลุ่มห้องที่ตั้งไว้ที่นี่ จะใช้เป็นตัวเลือก “กลุ่มเป้าหมาย (Target Audience)” ในหน้า Broadcast
            </p>
          </div>
          <button onClick={onClose} className="text-gray-400 hover:text-gray-700 dark:hover:text-slate-200 text-2xl leading-none px-2">×</button>
        </div>

        <div className="flex-1 grid grid-cols-1 md:grid-cols-5 min-h-0">
          {/* Group list */}
          <div className="md:col-span-2 border-r border-gray-200 dark:border-slate-700 flex flex-col min-h-0">
            <div className="p-4 border-b border-gray-100 dark:border-slate-700">
              <button
                onClick={() => { setDraft(emptyDraft()); setRoomInput(''); setRoomFilter(''); }}
                className="w-full px-4 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white font-medium text-sm"
              >
                + สร้างกลุ่มใหม่ (New Group)
              </button>
            </div>
            <div className="flex-1 overflow-y-auto p-2">
              {groups.length === 0 ? (
                <p className="text-sm text-gray-400 dark:text-slate-400 text-center py-8">ยังไม่มีกลุ่มห้อง</p>
              ) : groups.map(g => (
                <div
                  key={g.id}
                  className={`group rounded-lg p-3 mb-1 cursor-pointer border transition-colors ${draft?.id === g.id ? 'border-indigo-400 bg-indigo-50 dark:bg-indigo-900/30' : 'border-transparent hover:bg-gray-50 dark:hover:bg-slate-700/50'}`}
                  onClick={() => startEdit(g)}
                >
                  <div className="flex items-center justify-between gap-2">
                    <div className="flex items-center gap-2 min-w-0">
                      <span className="w-3 h-3 rounded-full flex-shrink-0" style={{ background: g.color || GROUP_COLORS[0] }} />
                      <span className="font-semibold text-sm text-gray-900 dark:text-slate-100 truncate">{g.name}</span>
                      <span className="text-xs text-gray-500 dark:text-slate-300 bg-gray-100 dark:bg-slate-700 rounded-full px-2 py-0.5">{g.roomNumbers.length} ห้อง</span>
                    </div>
                    <button
                      onClick={e => { e.stopPropagation(); remove(g); }}
                      className="text-xs text-red-600 dark:text-red-400 hover:bg-red-50 dark:hover:bg-red-900/30 rounded px-2 py-1 opacity-60 group-hover:opacity-100"
                    >
                      Delete
                    </button>
                  </div>
                  {g.description && <p className="text-xs text-gray-500 dark:text-slate-400 mt-1 truncate">{g.description}</p>}
                  <p className="text-xs text-gray-400 dark:text-slate-400 mt-1 truncate">{g.roomNumbers.join(', ')}</p>
                </div>
              ))}
            </div>
          </div>

          {/* Editor */}
          <div className="md:col-span-3 flex flex-col min-h-0">
            {!draft ? (
              <div className="flex-1 flex items-center justify-center text-sm text-gray-400 dark:text-slate-400 p-8 text-center">
                เลือกกลุ่มทางซ้ายเพื่อแก้ไข หรือกด “สร้างกลุ่มใหม่”
              </div>
            ) : (
              <>
                <div className="flex-1 overflow-y-auto p-5 space-y-4">
                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div>
                      <label className="block text-xs font-semibold text-gray-700 dark:text-slate-200 mb-1">ชื่อกลุ่ม (Group Name) *</label>
                      <input
                        value={draft.name}
                        onChange={e => setDraft({ ...draft, name: e.target.value })}
                        placeholder="เช่น VIP Suites, ชั้น 18 ฝั่งตะวันออก"
                        className="w-full bg-white dark:bg-slate-900 text-gray-900 dark:text-slate-100 placeholder-gray-400 dark:placeholder-slate-400 border border-gray-300 dark:border-slate-600 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                      />
                    </div>
                    <div>
                      <label className="block text-xs font-semibold text-gray-700 dark:text-slate-200 mb-1">คำอธิบาย (Description)</label>
                      <input
                        value={draft.description}
                        onChange={e => setDraft({ ...draft, description: e.target.value })}
                        placeholder="ไม่บังคับ"
                        className="w-full bg-white dark:bg-slate-900 text-gray-900 dark:text-slate-100 placeholder-gray-400 dark:placeholder-slate-400 border border-gray-300 dark:border-slate-600 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                      />
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-gray-700 dark:text-slate-200 mb-1">สี (Color)</label>
                    <div className="flex gap-2">
                      {GROUP_COLORS.map(c => (
                        <button
                          key={c}
                          onClick={() => setDraft({ ...draft, color: c })}
                          className={`w-7 h-7 rounded-full border-2 ${draft.color === c ? 'border-gray-900 dark:border-white scale-110' : 'border-white dark:border-slate-700'} shadow-sm transition-transform`}
                          style={{ background: c }}
                          title={c}
                        />
                      ))}
                    </div>
                  </div>

                  <div>
                    <label className="block text-xs font-semibold text-gray-700 dark:text-slate-200 mb-1">เพิ่มห้องด้วยการพิมพ์ (รองรับช่วง เช่น 1801-1816)</label>
                    <div className="flex gap-2">
                      <input
                        value={roomInput}
                        onChange={e => setRoomInput(e.target.value)}
                        onKeyDown={e => { if (e.key === 'Enter') { e.preventDefault(); addTypedRooms(); } }}
                        placeholder="1801-1816, 1901, 1902"
                        className="flex-1 bg-white dark:bg-slate-900 text-gray-900 dark:text-slate-100 placeholder-gray-400 dark:placeholder-slate-400 border border-gray-300 dark:border-slate-600 rounded-lg px-3 py-2 text-sm focus:outline-none focus:ring-2 focus:ring-indigo-500 focus:border-indigo-500"
                      />
                      <button onClick={addTypedRooms} className="px-4 py-2 rounded-lg bg-gray-100 dark:bg-slate-700 hover:bg-gray-200 dark:hover:bg-slate-600 text-sm font-medium text-gray-700 dark:text-slate-100">
                        Add
                      </button>
                    </div>
                  </div>

                  <div>
                    <div className="flex items-center justify-between mb-2 gap-2">
                      <label className="text-xs font-semibold text-gray-700 dark:text-slate-200">
                        เลือกห้อง (Selected: <span className="text-indigo-600 dark:text-indigo-400">{draft.rooms.size}</span>)
                      </label>
                      <div className="flex items-center gap-2">
                        <input
                          value={roomFilter}
                          onChange={e => setRoomFilter(e.target.value)}
                          placeholder="Filter rooms..."
                          className="bg-white dark:bg-slate-900 text-gray-900 dark:text-slate-100 placeholder-gray-400 dark:placeholder-slate-400 border border-gray-300 dark:border-slate-600 rounded-md px-2 py-1 text-xs w-32 focus:outline-none focus:ring-2 focus:ring-indigo-500"
                        />
                        <button onClick={() => setRooms(pickerRooms, true)} className="text-xs text-indigo-600 dark:text-indigo-400 hover:underline">Select all</button>
                        <button onClick={() => setRooms(pickerRooms, false)} className="text-xs text-gray-500 dark:text-slate-400 hover:underline">Clear</button>
                      </div>
                    </div>
                    {roomsByFloor.length === 0 ? (
                      <p className="text-xs text-gray-400 dark:text-slate-400 py-4 text-center border border-dashed border-gray-300 dark:border-slate-600 rounded-lg">
                        ไม่พบห้อง — พิมพ์หมายเลขห้องด้านบนเพื่อเพิ่ม
                      </p>
                    ) : (
                      <div className="space-y-2 border border-gray-200 dark:border-slate-700 bg-gray-50/50 dark:bg-slate-900/50 rounded-lg p-3 max-h-72 overflow-y-auto">
                        {roomsByFloor.map(([floor, rooms]) => {
                          const allOn = rooms.every(r => draft.rooms.has(r));
                          return (
                            <div key={floor} className="flex gap-2 items-start">
                              <button
                                onClick={() => setRooms(rooms, !allOn)}
                                className={`text-[11px] font-semibold w-16 flex-shrink-0 text-left px-2 py-1 rounded ${allOn ? 'bg-indigo-100 dark:bg-indigo-900/60 text-indigo-700 dark:text-indigo-200' : 'bg-gray-100 dark:bg-slate-700 text-gray-600 dark:text-slate-200 hover:bg-gray-200 dark:hover:bg-slate-600'}`}
                                title="Toggle whole floor"
                              >
                                {floor === 'Other' ? 'Other' : `ชั้น ${floor}`}
                              </button>
                              <div className="flex flex-wrap gap-1.5">
                                {rooms.map(r => {
                                  const on = draft.rooms.has(r);
                                  return (
                                    <button
                                      key={r}
                                      onClick={() => toggleRoom(r)}
                                      className={`text-xs font-mono px-2 py-1 rounded-md border transition-colors ${on ? 'text-white border-transparent' : 'bg-white dark:bg-slate-800 text-gray-700 dark:text-slate-200 border-gray-300 dark:border-slate-600 hover:border-indigo-400'}`}
                                      style={on ? { background: draft.color } : undefined}
                                    >
                                      {r}
                                    </button>
                                  );
                                })}
                              </div>
                            </div>
                          );
                        })}
                      </div>
                    )}
                  </div>
                </div>

                <div className="flex justify-end gap-2 px-5 py-3 border-t border-gray-200 dark:border-slate-700 bg-gray-50 dark:bg-slate-900/60">
                  <button onClick={() => setDraft(null)} className="px-4 py-2 rounded-lg text-sm font-medium text-gray-700 dark:text-slate-200 hover:bg-gray-200 dark:hover:bg-slate-700">
                    Cancel
                  </button>
                  <button
                    onClick={save}
                    disabled={saving}
                    className="px-5 py-2 rounded-lg bg-indigo-600 hover:bg-indigo-700 text-white text-sm font-medium disabled:opacity-50"
                  >
                    {saving ? 'Saving...' : draft.id ? 'Save Changes' : 'Create Group'}
                  </button>
                </div>
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
};

export default RoomGroupManager;

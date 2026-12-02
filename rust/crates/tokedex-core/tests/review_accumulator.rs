use serde_json::json;
use std::{
    alloc::{GlobalAlloc, Layout, System},
    cell::Cell,
};
use tokedex_core::ir::{CanonicalStreamAccumulator, CanonicalStreamEvent, output_text};

struct CountingAllocator;
thread_local! {
    static TRACK: Cell<bool> = const { Cell::new(false) };
    static ALLOCATED: Cell<usize> = const { Cell::new(0) };
}
fn count(bytes: usize) {
    if TRACK.try_with(Cell::get).unwrap_or(false) {
        let _ = ALLOCATED.try_with(|value| value.set(value.get() + bytes));
    }
}
unsafe impl GlobalAlloc for CountingAllocator {
    unsafe fn alloc(&self, layout: Layout) -> *mut u8 {
        count(layout.size());
        unsafe { System.alloc(layout) }
    }
    unsafe fn alloc_zeroed(&self, layout: Layout) -> *mut u8 {
        count(layout.size());
        unsafe { System.alloc_zeroed(layout) }
    }
    unsafe fn dealloc(&self, pointer: *mut u8, layout: Layout) {
        unsafe { System.dealloc(pointer, layout) }
    }
    unsafe fn realloc(&self, pointer: *mut u8, layout: Layout, size: usize) -> *mut u8 {
        count(size);
        unsafe { System.realloc(pointer, layout, size) }
    }
}
#[global_allocator]
static ALLOCATOR: CountingAllocator = CountingAllocator;

#[test]
fn deltas_do_not_copy_large_existing_output_and_snapshots_remain_independent() {
    let mut accumulator = CanonicalStreamAccumulator::new();
    let mut response = json!({"id":"fixture-response","object":"response","provider":"fixture","model":"fixture-model","createdAt":1,"status":"in_progress","output":[{"type":"message","id":"fixture-message","assistantMessageId":"fixture-turn","role":"assistant","content":[{"type":"output_text","text":"x".repeat(1024*1024),"annotations":[]}]}]});
    accumulator.apply(&CanonicalStreamEvent::from_value(json!({"type":"response.created","responseId":"fixture-response","sequenceNumber":0,"response":response})).unwrap()).unwrap();
    // The first append may grow the string. Measure subsequent small deltas,
    // which must not reallocate the preceding megabyte on every token.
    let delta = |sequence| {
        CanonicalStreamEvent::from_value(json!({"type":"response.output_text.delta","responseId":"fixture-response","sequenceNumber":sequence,"outputIndex":0,"contentIndex":0,"itemId":"fixture-message","delta":"λ"})).unwrap()
    };
    accumulator.apply(&delta(1)).unwrap();
    let before = accumulator.current().unwrap();
    let second = delta(2);
    ALLOCATED.with(|value| value.set(0));
    TRACK.with(|value| value.set(true));
    let applied = accumulator.apply(&second);
    TRACK.with(|value| value.set(false));
    applied.unwrap();
    let allocated = ALLOCATED.with(Cell::get);
    assert!(
        allocated < 64 * 1024,
        "a tiny delta allocated {allocated} bytes for existing output"
    );
    assert!(output_text(&before).ends_with("xλ"));
    assert!(output_text(&accumulator.current().unwrap()).ends_with("xλλ"));
    response["status"] = json!("completed");
    response["output"][0]["content"][0]["text"] = json!("terminal authoritative text");
    accumulator.apply(&CanonicalStreamEvent::from_value(json!({"type":"response.completed","responseId":"fixture-response","sequenceNumber":3,"response":response})).unwrap()).unwrap();
    assert_eq!(
        output_text(&accumulator.value().unwrap()),
        "terminal authoritative text"
    );
}

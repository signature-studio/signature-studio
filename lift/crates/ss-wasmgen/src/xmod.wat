;; This module is merged into the engine, not instantiated separately.
;; Each engine instance (including pthreads) owns its page map and counters.
(module
  (type $call (func (param i32 i32) (result i32)))
  (import "env" "ss_xmod_table" (table $plugins 512 funcref))
  (memory $pages 1 1)
  (export "ss_xmod_pages" (memory $pages))
  (global $count (mut i32) (i32.const 0))
  (export "ss_xmod_count" (global $count))
  (global $unindexed (mut i32) (i32.const 0))
  (export "ss_xmod_unindexed" (global $unindexed))
  (func $route (export "ss_xmod_route") (param $va i32) (param $progress i32) (result i32)
    (local $slot i32)
    ;; The map covers 0..2 GiB: one u16 per 64 KiB VA page, slot + 1 (0 = absent).
    (if (i32.ge_s (local.get $va) (i32.const 0))
      (then
        (if (local.tee $slot
              (i32.load16_u $pages (i32.shl (i32.shr_u (local.get $va) (i32.const 16)) (i32.const 1))))
          (then
            (if (call_indirect $plugins (type $call) (local.get $va) (local.get $progress)
                  (i32.sub (local.get $slot) (i32.const 1)))
              (then (return (i32.const 1))))))))
    ;; Preserve the scan for modules whose image could not be page-indexed.
    (if (global.get $unindexed)
      (then
        (local.set $slot (i32.const 0))
        (block $done
          (loop $scan
            (br_if $done (i32.ge_u (local.get $slot) (global.get $count)))
            (if (call_indirect $plugins (type $call) (local.get $va) (local.get $progress) (local.get $slot))
              (then (return (i32.const 1))))
            (local.set $slot (i32.add (local.get $slot) (i32.const 1)))
            (br $scan)))))
    (i32.const 0)))

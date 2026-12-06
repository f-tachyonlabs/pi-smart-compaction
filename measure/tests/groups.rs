use pi_compaction_measure::compaction::{CompactionValues, Rereads};
use pi_compaction_measure::groups::group_values;
use pi_compaction_measure::output::table;

fn compaction(window: usize, calls: usize) -> CompactionValues {
    CompactionValues {
        source: "pi",
        summary_source: "pi".to_owned(),
        window,
        rereads: Rereads {
            calls,
            ..Rereads::default()
        },
        ..CompactionValues::default()
    }
}

#[test]
fn a_compaction_at_the_end_of_a_session_is_not_in_the_no_rereads_share() {
    let end = compaction(0, 0);
    let groups = group_values(&[(0, &end)]);
    assert_eq!(groups[0].zero_reread_share, None);
    // The table shows "-" for both re-read columns.
    let text = table(&groups, "H");
    let row = text.lines().nth(3).unwrap();
    // The last 4 cells: Mean reduction, Re-reads per 100, No re-reads, Mean summary cost.
    let cells: Vec<&str> = row.split_whitespace().rev().take(4).collect();
    assert_eq!(cells, ["$0.00", "-", "-", "-"], "{row}");
    // With one compaction that has a window: only that one counts.
    let with = compaction(5, 1);
    let groups = group_values(&[(0, &end), (0, &with)]);
    assert_eq!(groups[0].zero_reread_share, Some(0.0));
}

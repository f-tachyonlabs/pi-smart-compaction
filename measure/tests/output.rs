use pi_compaction_measure::groups::GroupValues;
use pi_compaction_measure::output::{table, thousands};

#[test]
fn thousands_puts_commas_between_groups_of_3_digits() {
    assert_eq!(thousands(0), "0");
    assert_eq!(thousands(999), "999");
    assert_eq!(thousands(1_000), "1,000");
    assert_eq!(thousands(1_234_567), "1,234,567");
}

#[test]
fn a_median_with_a_half_has_the_commas_too() {
    let group = GroupValues {
        name: "cached summary".to_owned(),
        count: 2,
        sessions: 1,
        median_words: 1_589.5,
        ..GroupValues::default()
    };
    let text = table(&[group], "Header");
    let row = text
        .lines()
        .find(|l| l.starts_with("cached summary"))
        .unwrap();
    assert!(row.contains(" 1,589.5 "), "{row}");
}

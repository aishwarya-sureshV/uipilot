Feature: Corrupted bank entries are never trusted

  Scenario: A tampered storage state is discarded and a fresh login happens
    Given the banked session file is corrupted
    When a new session is started from the bank
    Then the corrupt bank entry was discarded because "checksum mismatch"
    And a full login happened
    When I open the portal
    Then I see the welcome message

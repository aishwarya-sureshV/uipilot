Feature: Confirmation dialogs

  Scenario: Dismiss, then confirm, a cancellation
    Given the demo data is reset
    And I am on the orders screen
    When I search for order "ORD-0005"
    And I open order "ORD-0005"
    Then the order status is "Pending"
    When I start cancelling the order
    And I keep the order
    Then the order status is "Pending"
    When I start cancelling the order
    And I confirm the cancellation
    Then the order status is "Cancelled"

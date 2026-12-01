Feature: Overlay dropdown filtering

  Background:
    Given the demo data is reset
    And I am on the orders screen

  Scenario Outline: Filter orders by <status>
    When I filter orders by status "<status>"
    Then every visible order has status "<status>"

    Examples:
      | status    |
      | Shipped   |
      | Delivered |
